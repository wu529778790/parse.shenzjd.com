// @ts-nocheck
/**
 * 小红书解析对 rednote.com 的识别（2026-12-26）。
 *
 * 生产容器实测：从本服务（新加坡）出口，短链 → www.xiaohongshu.com/discovery/item/…
 * 之后还会被 302 到 www.rednote.com 的同一路径；失效/风控的笔记再被 302 到
 * www.rednote.com/404/sec_<token>。解析器此前只认 xiaohongshu.com，
 * 这些情况全部落到兜底的「数据结构不匹配」。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import xhs from "@/lib/parsers/xhs";
import { identifyPlatform } from "@/lib/platforms";

const originalFetch = global.fetch;

const NOTE_ID = "6aa816c2";
const NOTE_STATE = JSON.stringify({
  note: {
    currentNoteId: NOTE_ID,
    noteDetailMap: {
      [NOTE_ID]: {
        note: {
          title: "测试笔记",
          desc: "内容",
          user: { nickName: "作者", userId: "u1" },
          imageList: [{ urlDefault: "https://sns-webpic.example.com/1.jpg" }],
        },
      },
    },
  },
});
// 风控/失效页：有 __INITIAL_STATE__，但没有任何笔记数据
const RISK_STATE = JSON.stringify({ global: {}, note: {} });

function pageResponse(url, state) {
  const resp = new Response(
    `<html><script>window.__INITIAL_STATE__=${state}</script></html>`,
    { status: 200 }
  );
  // mock 的 Response 不会像 undici 那样自动填 url，手动补上
  Object.defineProperty(resp, "url", { value: url });
  return resp;
}
function redirect(from, location) {
  const resp = new Response(null, { status: 302, headers: { location } });
  Object.defineProperty(resp, "url", { value: from });
  return resp;
}

const SHORT = "https://xhslink.cn/o/57ocV3bDobA";
const CN_NOTE = `https://www.xiaohongshu.com/discovery/item/${NOTE_ID}?xsec_token=abc`;
const REDNOTE_NOTE = `https://www.rednote.com/discovery/item/${NOTE_ID}?xsec_token=abc`;
const REDNOTE_RISK = "https://www.rednote.com/404/sec_EpEXUsKo";

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("xhs：rednote.com 别名", () => {
  it("rednote.com 链接能被识别为小红书", () => {
    expect(identifyPlatform("https://www.rednote.com/discovery/item/6aa816c2")).toBe("redbook");
  });

  it("短链 → xiaohongshu.com → 302 → rednote.com：仍能解析笔记", async () => {
    global.fetch = vi.fn().mockImplementation(async (url) => {
      if (url === SHORT) return redirect(SHORT, CN_NOTE);
      if (url.startsWith("https://www.xiaohongshu.com/")) return redirect(url, REDNOTE_NOTE);
      return pageResponse(url, NOTE_STATE);
    });

    const result = await xhs(SHORT);

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("测试笔记");
  });

  it("最终落在 rednote.com 的 /404/sec_ 风控/失效页：给出明确的失效提示", async () => {
    global.fetch = vi.fn().mockImplementation(async (url) => {
      if (url === SHORT) return redirect(SHORT, CN_NOTE);
      if (url.startsWith("https://www.xiaohongshu.com/")) return redirect(url, REDNOTE_NOTE);
      if (url.startsWith("https://www.rednote.com/discovery/")) return redirect(url, REDNOTE_RISK);
      return pageResponse(url, RISK_STATE);
    });

    const result = await xhs(SHORT);

    expect(result.code).toBe(400);
    expect(result.msg).toContain("已失效或被小红书限制访问");
    expect(result.msg).not.toContain("数据结构不匹配");
  });

  it("rednote.com 上缺笔记 ID的链接：提示缺少笔记 ID，而不是数据结构不匹配", async () => {
    const explore = "https://www.rednote.com/explore?secondshare=1";
    global.fetch = vi.fn().mockImplementation(async (url) => pageResponse(url, RISK_STATE));

    const result = await xhs(explore);

    expect(result.code).toBe(400);
    expect(result.msg).toContain("缺少笔记 ID");
  });

  it("落在 rednote.com 登录页：按需登录处理", async () => {
    const login = `https://www.rednote.com/login?redirectPath=${encodeURIComponent(REDNOTE_NOTE)}`;
    global.fetch = vi.fn().mockImplementation(async (url) => {
      if (url === login) return pageResponse(url, RISK_STATE);
      // 短链与 redirectPath 指向的真实笔记地址都被 302 到登录页
      return redirect(url, login);
    });

    const result = await xhs(SHORT);

    expect(result.code).toBe(403);
    expect(result.msg).toContain("登录");
  });
});
