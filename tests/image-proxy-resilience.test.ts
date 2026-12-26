// @ts-nocheck
/**
 * image 代理的健壮性（2026-12-26 日志复盘）：
 * - 网络层失败重试一次（线上 5 天 9 次 502 全部是图床连接重置/超时）；
 * - 读响应体阶段的超时必须兜住（曾抛到 Next，打出 26 行 TimeoutError 全栈并返回 500）；
 * - 缓存有条数上限（此前无上限）；
 * - 限频纵深防御。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/image/route.js";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

const jpeg = (body = "img") =>
  new Response(body, { status: 200, headers: { "content-type": "image/jpeg" } });

function makeReq(target, ip = "203.0.113.42", init = {}) {
  return new Request(
    "http://localhost/api/image?url=" + encodeURIComponent(target),
    { headers: { "x-forwarded-for": ip }, ...init }
  );
}

describe("image 代理：健壮性", () => {
  let fetchMock;
  let warn;

  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    fetchMock = vi.fn(async () => jpeg());
    vi.stubGlobal("fetch", fetchMock);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("网络层失败重试一次，第二次成功则正常返回", async () => {
    fetchMock
      .mockRejectedValueOnce(
        Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })
      )
      .mockImplementation(async () => jpeg());

    const res = await GET(makeReq("https://cdn.example.com/retry-ok.jpg"));

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("img");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("重试后仍失败：502，且只落一行带重试次数的日志", async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } })
    );

    const res = await GET(makeReq("https://cdn.example.com/retry-fail.jpg"));

    expect(res.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("image-proxy fetch 失败"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("重试 1 次后放弃");
    expect(lines[0]).toContain("ETIMEDOUT");
  });

  it("读响应体阶段超时：返回 502，不抛到 Next", async () => {
    // 响应头已到，读体时被 AbortSignal.timeout 掐断
    fetchMock.mockImplementation(async () => {
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(
              new DOMException("The operation was aborted due to timeout", "TimeoutError")
            );
          },
        }),
        { status: 200, headers: { "content-type": "image/jpeg" } }
      );
    });

    const res = await GET(makeReq("https://cdn.example.com/read-timeout.jpg"));

    expect(res.status).toBe(502);
    expect(await res.text()).toBe("Upstream read failed");
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("读取响应体失败"));
    expect(lines).toHaveLength(1);
  });

  it("缓存有条数上限：超出后最久未用的条目被逐出，其余仍命中", async () => {
    // 每个请求用不同来源 IP，避免触发限频
    for (let i = 0; i < 301; i++) {
      const res = await GET(
        makeReq(`https://cdn.example.com/c${i}.jpg`, `198.51.100.${Math.floor(i / 200)}.${i % 200}`)
      );
      expect(res.status).toBe(200);
    }
    expect(fetchMock).toHaveBeenCalledTimes(301);

    // 第 1 张已被逐出 → 重新回源
    await (await GET(makeReq("https://cdn.example.com/c0.jpg", "198.51.100.9.1"))).text();
    expect(fetchMock).toHaveBeenCalledTimes(302);

    // 最后一张仍在缓存 → 不回源
    await (await GET(makeReq("https://cdn.example.com/c300.jpg", "198.51.100.9.2"))).text();
    expect(fetchMock).toHaveBeenCalledTimes(302);
  });

  it("限频纵深防御：同一来源 10 秒内第 61 次起 429 + Retry-After", async () => {
    // 独立来源 IP：限频器是模块级的，前面用例对其它 IP 的放行不应占这里的额度
    const ip = "192.0.2.77";
    for (let i = 0; i < 60; i++) {
      const res = await GET(makeReq(`https://cdn.example.com/limited-${i}.jpg`, ip));
      expect(res.status).toBe(200);
      await res.body?.cancel?.().catch(() => {});
    }
    const res = await GET(makeReq("https://cdn.example.com/limited-x.jpg", ip));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });
});
