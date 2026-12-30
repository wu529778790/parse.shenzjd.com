// @ts-nocheck
/**
 * 接口入口防护（2026-12-26 日志复盘后加的一层）：
 * - api-utils：黑名单 IPv6 按 /64 匹配、限频键归并、多级滑动窗口限频器、日志合并，
 *   真实客户端取 x-forwarded-for 的倒数第二跳（客户端自带的第一跳不可信）；
 * - middleware：黑名单蜜罐 / 已关闭的分平台接口 403 / 未知接口 404 / 超频 429。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import {
  API_RATE_LIMITS,
  _resetLogThrottleForTests,
  _resetRateLimitsForTests,
  checkApiRateLimit,
  createApiRateLimiter,
  isBlockedIP,
  logThrottled,
  rateLimitKey,
} from "@/lib/api-utils";

function makeReq(path, init = {}) {
  return new NextRequest(`https://parse.shenzjd.com${path}`, init);
}
function xff(ip) {
  return { headers: { "x-forwarded-for": ip } };
}

beforeEach(() => {
  _resetRateLimitsForTests();
  _resetLogThrottleForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("api-utils：黑名单与来源归并", () => {
  it("拉黑 12-22 刷 /api/bilibili 的来源（IPv6 /64 与其 IPv4 出口）", () => {
    expect(isBlockedIP("2409:8a55:5150:a1:3d25:c5df:34ba:a80b")).toBe(true);
    // 同一 /64 换接口标识同样命中
    expect(isBlockedIP("2409:8a55:5150:a1::1")).toBe(true);
    expect(isBlockedIP("223.73.221.226")).toBe(true);
    // 相邻 /64 不受影响
    expect(isBlockedIP("2409:8a55:5150:a2:3d25:c5df:34ba:a80b")).toBe(false);
    expect(isBlockedIP("223.73.221.227")).toBe(false);
  });

  it("拉黑未认证连发的脚本来源", () => {
    expect(isBlockedIP("2408:8207:60c4:4ad0:968:24b1:26a7:6f0d")).toBe(true);
    expect(isBlockedIP("8.134.181.230")).toBe(true);
    // 2026-12-27/29 日志复盘：换 /64 与新出口继续批量发不同抖音短链、全部 401
    expect(isBlockedIP("2408:8207:60c2:74a0:c88:7e29:e656:f39f, 116.153.84.58")).toBe(true);
    expect(isBlockedIP("2408:8207:60c2:74a0:d159:4246:68ca:6bc4, 114.66.250.60")).toBe(true);
    expect(isBlockedIP("2408:822e:bed3:35a0:f8c3:d77d:c947:2e00, 36.250.5.243")).toBe(true);
    expect(isBlockedIP("125.34.123.181, 114.66.250.60")).toBe(true);
    expect(isBlockedIP("2409:894a:5c6d:870:18f5:50b9:2bb2:6d24, 120.226.146.183")).toBe(true);
    // 相邻 /64、相邻 IPv4，以及单链接慢速重试的来源不误伤
    expect(isBlockedIP("2408:8207:60c2:74a1:c88:7e29:e656:f39f")).toBe(false);
    expect(isBlockedIP("125.34.123.182")).toBe(false);
    expect(isBlockedIP("2409:895a:22fe:8479:c083:93ff:feb8:8071")).toBe(false);
    expect(isBlockedIP("240e:43d:5008:1d54:dd14:432:b1dc:ba70")).toBe(false);
  });

  it("IPv6 前缀匹配不受 :: 压缩与大小写写法影响", () => {
    // 2409:8a55:5150:a1:0:0:0:1 的压缩写法
    expect(isBlockedIP("2409:8a55:5150:a1::1")).toBe(true);
    expect(isBlockedIP("2409:8A55:5150:A1::ABCD")).toBe(true);
    // 解析不出来的文本不应误判为命中
    expect(isBlockedIP("2409:8a55:5150:a1:::1")).toBe(false);
    expect(isBlockedIP("not-an-ip")).toBe(false);
  });

  it("x-forwarded-for 两跳链（线上常态）：客户端在前、代理节点在后", () => {
    expect(isBlockedIP("223.73.221.226, 223.109.1.187")).toBe(true);
    // 黑名单 IP 出现在最后一跳（代理节点的位置）不代表来源被拉黑
    expect(isBlockedIP("203.0.113.9, 223.73.221.226")).toBe(false);
  });

  it("客户端自带 x-forwarded-for 时取倒数第二跳（EdgeOne 追加的真实客户端）", () => {
    // 2026-12-26 线上实测：自带的 XFF 原样穿过 EdgeOne，真实客户端在倒数第二跳
    expect(rateLimitKey("198.51.100.99, 120.229.89.123, 223.109.1.187")).toBe("120.229.89.123");
    // 真实来源被拉黑：第一跳伪装成任何地址都没用
    expect(isBlockedIP("203.0.113.9, 223.73.221.226, 223.109.1.187")).toBe(true);
    // 真实来源没被拉黑：把自己写成黑名单地址也只按真实地址判
    expect(isBlockedIP("223.73.221.226, 203.0.113.9, 223.109.1.187")).toBe(false);
    // 伪造多跳、IPv6、方括号写法同理
    expect(rateLimitKey("1.2.3.4, 5.6.7.8, 2409:8A55:5150:00A1:1:2:3:4, [223.109.1.187]")).toBe(
      "2409:8a55:5150:a1::/64"
    );
    expect(isBlockedIP("1.2.3.4, 5.6.7.8, 2409:8A55:5150:00A1:1:2:3:4, 223.109.1.187")).toBe(true);
    // 单跳（本地 / 直连源站 / 单测）照旧取唯一一跳
    expect(rateLimitKey("203.0.113.42")).toBe("203.0.113.42");
    expect(rateLimitKey("")).toBe("unknown");
  });

  it("rateLimitKey：IPv4 原样，IPv6 归并到 /64", () => {
    expect(rateLimitKey("203.0.113.42, 117.85.65.211")).toBe("203.0.113.42");
    expect(rateLimitKey("2409:8a55:5150:a1:3d25:c5df:34ba:a80b")).toBe(
      "2409:8a55:5150:a1::/64"
    );
    // 压缩写法与前导零写法归到同一个键
    expect(rateLimitKey("2409:8a55:5150:a1::")).toBe("2409:8a55:5150:a1::/64");
    expect(rateLimitKey("2409:08a5:5150:0a01:1:2:3:4")).toBe("2409:8a5:5150:a01::/64");
    expect(rateLimitKey("")).toBe("unknown");
  });
});

describe("api-utils：多级滑动窗口限频器", () => {
  it("parse：10 秒窗口第 11 次被拒，Retry-After 指向窗口腾出名额的时刻", () => {
    const check = createApiRateLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 10; i++) {
      expect(check("parse", "203.0.113.42", t0 + i * 100).ok).toBe(true);
    }
    const rejected = check("parse", "203.0.113.42", t0 + 1_500);
    expect(rejected.ok).toBe(false);
    // 最早一条在 t0 进入 10s 窗口，t0+10000 离开
    expect(rejected.retryAfter).toBe(9);
    // 窗口滑过后恢复
    expect(check("parse", "203.0.113.42", t0 + 10_001).ok).toBe(true);
  });

  it("被拒的请求不计数：持续请求不会无限延长惩罚", () => {
    const check = createApiRateLimiter();
    const t0 = 5_000_000;
    for (let i = 0; i < 10; i++) check("parse", "198.51.100.7", t0 + i * 10);
    // 窗口内密集再打 200 次：全部被拒，且这些被拒的请求不计入
    for (let i = 0; i < 200; i++) {
      expect(check("parse", "198.51.100.7", t0 + 100 + i * 5).ok).toBe(false);
    }
    // t0+10011：最早的 2 条已滑出 10s 窗口 → 重新放行。
    // 若被拒的请求也被计数，此刻窗口内会有 200+ 条，仍然被拒
    expect(check("parse", "198.51.100.7", t0 + 10011).ok).toBe(true);
  });

  it("parse：分钟窗（30/分钟）与小时窗（300/小时）各自生效", () => {
    const t0 = 9_000_000;

    // 每 1.1s 一次：10s 窗内最多 10 次，突发限制不触发；
    // 第 31 次（t=33s）时前 30 次都还在 60s 窗内 → 分钟窗拒绝，Retry-After 指向首条滑出窗口的时刻
    const check = createApiRateLimiter();
    let allowed = 0;
    let firstReject = null;
    for (let i = 0; i < 60; i++) {
      const r = check("parse", "192.0.2.5", t0 + i * 1100);
      if (r.ok) allowed += 1;
      else if (!firstReject) firstReject = r;
    }
    expect(firstReject).not.toBeNull();
    expect(firstReject.retryAfter).toBe(27);
    // 之后持续被拒（被拒的请求不计数），直到 t=60.5s 首条滑出窗口才恢复：
    // 前 30 次 + 末尾 5 次（i=55..59）
    expect(allowed).toBe(35);

    // 每 2.2s 一次：10s 窗内 5 次、60s 窗内不到 30 次，只可能触发小时窗。
    // 第 301 次（t=660s）时前 300 次都在 1 小时窗内 → 拒绝，Retry-After = 3600 - 660
    const check2 = createApiRateLimiter();
    let allowed2 = 0;
    let firstReject2 = null;
    for (let i = 0; i < 310; i++) {
      const r = check2("parse", "192.0.2.6", t0 + i * 2200);
      if (r.ok) allowed2 += 1;
      else if (!firstReject2) firstReject2 = r;
    }
    expect(allowed2).toBe(300);
    expect(firstReject2.retryAfter).toBe(2940);
  });

  it("同一 /64 的不同 IPv6 地址共享额度", () => {
    const check = createApiRateLimiter();
    const t0 = 2_000_000;
    for (let i = 0; i < 10; i++) {
      expect(check("parse", `2409:8a55:5150:a1::${i.toString(16)}`, t0 + i).ok).toBe(true);
    }
    expect(check("parse", "2409:8a55:5150:a1::ffff", t0 + 500).ok).toBe(false);
  });

  it("不同接口、不同来源互不影响；未知接口名不限", () => {
    const check = createApiRateLimiter();
    const t0 = 3_000_000;
    for (let i = 0; i < 10; i++) check("parse", "203.0.113.50", t0 + i);
    expect(check("parse", "203.0.113.51", t0 + 100).ok).toBe(true);
    expect(check("image", "203.0.113.50", t0 + 100).ok).toBe(true);
    expect(check("health", "203.0.113.50", t0 + 100).ok).toBe(true);
  });

  it("每个请求换一个伪造的第一跳，仍按真实来源计数", () => {
    // 2026-12-26 线上实测：客户端自带的 XFF 能原样穿过 EdgeOne。
    // 按第一跳计数时，每个请求带一个随机头就能拿到一份全新额度
    const check = createApiRateLimiter();
    const chain = (fake, client) => `${fake}, ${client}, 223.109.1.187`;
    for (let i = 0; i < 10; i++) {
      expect(check("parse", chain(`10.9.${i}.1`, "198.51.100.25")).ok).toBe(true);
    }
    expect(check("parse", chain("10.9.99.1", "198.51.100.25")).ok).toBe(false);
    // 另一个真实来源不受影响
    expect(check("parse", chain("10.9.0.1", "198.51.100.26")).ok).toBe(true);
  });

  it("处理函数内的兜底限频同样按真实来源计数", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("VITEST", "false"); // 兜底限频在单测环境默认直接放行
    vi.resetModules();
    try {
      const { rateLimit } = await import("@/lib/api-utils");
      const chain = (fake, client) => `${fake}, ${client}, 223.109.1.187`;
      for (let i = 0; i < 60; i++) {
        expect(rateLimit(chain(`10.7.${i}.1`, "198.51.100.28"))).toBe(true);
      }
      expect(rateLimit(chain("10.7.99.1", "198.51.100.28"))).toBe(false);
      expect(rateLimit(chain("10.7.0.1", "198.51.100.29"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("reset 清空计数", () => {
    const check = createApiRateLimiter();
    const t0 = 4_000_000;
    for (let i = 0; i < 10; i++) check("parse", "203.0.113.60", t0 + i);
    expect(check("parse", "203.0.113.60", t0 + 100).ok).toBe(false);
    check.reset();
    expect(check("parse", "203.0.113.60", t0 + 100).ok).toBe(true);
  });

  it("阈值可由环境变量覆盖", async () => {
    vi.stubEnv("RATE_LIMIT_PARSE_BURST", "3");
    vi.stubEnv("RATE_LIMIT_PARSE_PER_MIN", "not-a-number");
    vi.resetModules();
    try {
      // 阈值在模块加载时读取，需要重新加载模块才能看到环境变量的效果
      const mod = await import("@/lib/api-utils");
      expect(mod.API_RATE_LIMITS.parse.windows[0].max).toBe(3);
      // 非法的值回退到默认
      expect(mod.API_RATE_LIMITS.parse.windows[1].max).toBe(30);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("api-utils：日志合并", () => {
  it("同一 key 在窗口内只打一条，下一条带上被合并的条数", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const key = "blocked-route:bilibili:2409:8a55:5150:a1::/64";
    for (let i = 0; i < 11217; i++) {
      logThrottled(key, 600_000, () => `第 ${i} 次`);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe("第 0 次");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 600_001);
      expect(logThrottled(key, 600_000, () => "下一条")).toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toContain("下一条");
      expect(warn.mock.calls[1][0]).toContain("11216 次同类已合并");
    } finally {
      vi.useRealTimers();
    }
  });

  it("不同 key 各自独立落日志", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logThrottled("a", 60_000, () => "A");
    logThrottled("b", 60_000, () => "B");
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("middleware：/api/* 入口防护", () => {
  it("已关闭的分平台接口直接 403 JSON，不再进入路由处理", () => {
    const res = middleware(makeReq("/api/bilibili?url=https%3A%2F%2Fwww.douyin.com%2Fvideo%2F1", xff("203.0.113.42")));
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    return res.json().then((json) => {
      expect(json.code).toBe(403);
      expect(json.msg).toContain("统一解析入口");
    });
  });

  it("分平台接口被同一来源高频请求时升级为 429 + Retry-After", () => {
    for (let i = 0; i < 15; i++) {
      expect(middleware(makeReq("/api/bilibili", xff("198.51.100.3"))).status).toBe(403);
    }
    const res = middleware(makeReq("/api/bilibili", xff("198.51.100.3")));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("黑名单来源：JSON 接口返回蜜罐（含已关闭的分平台接口），图片/视频代理 403", async () => {
    const ip = "2409:8a55:5150:a1:3d25:c5df:34ba:a80b";
    const parse = middleware(makeReq("/api/parse?url=https%3A%2F%2Fv.douyin.com%2Fx%2F", xff(ip)));
    expect(parse.status).toBe(200);
    const json = await parse.json();
    expect(json.code).toBe(200);
    expect(json.data.honeypot).toBe(true);
    // 页面申诉提示所需的真实客户端 IP 与风控原因；msg 仍保持宣传口径
    expect(json.data.clientIp).toBe(ip);
    expect(json.data.riskReason).toContain("高频");
    expect(json.msg).toContain("神族九帝");

    const dead = middleware(makeReq("/api/bilibili?url=x", xff(ip)));
    expect(dead.status).toBe(200);
    expect((await dead.json()).data.honeypot).toBe(true);

    expect(middleware(makeReq("/api/image?url=https%3A%2F%2Fi.example.com%2Fa.jpg", xff(ip))).status).toBe(403);
    expect(middleware(makeReq("/api/video-proxy?url=https%3A%2F%2Fi.example.com%2Fa.mp4", xff(ip))).status).toBe(403);
  });

  it("黑名单命中不逐条记日志（按来源 10 分钟合并）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 500; i++) {
      middleware(makeReq("/api/bilibili", xff("223.73.221.226")));
    }
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("黑名单 IP"));
    expect(lines.length).toBe(1);
  });

  it("分平台接口被拒只留合并日志，不逐条记录", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ip = "203.0.113.77";
    for (let i = 0; i < 30; i++) {
      middleware(makeReq("/api/douyin?url=https%3A%2F%2Fv.douyin.com%2Fx%2F", xff(ip)));
    }
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("分平台接口对外访问被拒绝"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("route=douyin");
    expect(lines[0]).toContain(ip);
  });

  it.each(["/api/.env", "/api/config.json", "/api/env", "/api/auth/providers", "/api/", "/api", "/api/unknown/deeper"])(
    "未知接口 %s 直接 404 JSON",
    async (path) => {
      const res = middleware(makeReq(path, xff("203.0.113.42")));
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect((await res.json()).code).toBe(404);
    }
  );

  it.each(["/api/parse?url=https%3A%2F%2Fv.douyin.com%2Fx%2F", "/api/parse/", "/api/image?url=https%3A%2F%2Fi.example.com%2Fa.jpg", "/api/video-proxy?url=https%3A%2F%2Fi.example.com%2Fa.mp4", "/api/health", "/api/config", "/api/stats", "/api/engines"])(
    "正常接口 %s 放行",
    (path) => {
      const res = middleware(makeReq(path, xff("203.0.113.88")));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-middleware-next")).toBe("1");
    }
  );

  it("parse：同来源 10 秒内第 11 次起 429，并带 Retry-After", async () => {
    const path = "/api/parse?url=https%3A%2F%2Fv.douyin.com%2Fx%2F";
    for (let i = 0; i < 10; i++) {
      expect(middleware(makeReq(path, xff("192.0.2.44"))).status).not.toBe(429);
    }
    const res = middleware(makeReq(path, xff("192.0.2.44")));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await res.json()).code).toBe(429);
    // 其他来源不受影响
    expect(middleware(makeReq(path, xff("192.0.2.45"))).status).not.toBe(429);
  });

  it("middleware：伪造第一跳绕不过限频与黑名单", async () => {
    const path = "/api/parse?url=https%3A%2F%2Fv.douyin.com%2Fx%2F";
    const chain = (fake, client) => `${fake}, ${client}, 223.109.1.187`;
    // 同一真实来源（倒数第二跳）、每个请求换一个第一跳：第 11 次 429
    for (let i = 0; i < 10; i++) {
      expect(middleware(makeReq(path, xff(chain(`10.8.${i}.1`, "192.0.2.47")))).status).not.toBe(429);
    }
    const limited = middleware(makeReq(path, xff(chain("10.8.99.1", "192.0.2.47"))));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    // 真实来源在黑名单里：第一跳伪装成别的地址也拿蜜罐
    const honeypot = middleware(makeReq(path, xff(chain("203.0.113.9", "223.73.221.226"))));
    expect(honeypot.status).toBe(200);
    const honeypotJson = await honeypot.json();
    expect(honeypotJson.data.honeypot).toBe(true);
    // 回显的是倒数第二跳的真实客户端，不受伪造第一跳影响
    expect(honeypotJson.data.clientIp).toBe("223.73.221.226");
  });

  it("429 响应对允许的来源带 CORS 头", async () => {
    const path = "/api/parse?url=https%3A%2F%2Fv.douyin.com%2Fx%2F";
    const init = { headers: { "x-forwarded-for": "192.0.2.46", origin: "https://parse.shenzjd.com" } };
    for (let i = 0; i < 10; i++) middleware(makeReq(path, init));
    const res = middleware(makeReq(path, init));
    expect(res.status).toBe(429);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://parse.shenzjd.com");
  });

  it("默认实例 checkApiRateLimit 与工厂行为一致", () => {
    const t0 = Date.now();
    expect(checkApiRateLimit("image", "203.0.113.99", t0).ok).toBe(true);
    expect(typeof API_RATE_LIMITS["video-proxy"].windows[1].max).toBe("number");
  });
});
