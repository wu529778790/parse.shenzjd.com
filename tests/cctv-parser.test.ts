import { afterEach, describe, expect, it, vi } from "vitest";
import cctv, { extractPid, parseVdnResponse } from "@/lib/parsers/cctv";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const PID = "00e121ae62194fec8ab20e5b8eb9a89a";

function pageHtml(pid) {
  return `<html><script>var guid = "${pid}"; var videoCenterId = "x";</script></html>`;
}

const VDN_RESPONSE = {
  data: {
    title: "新闻联播 2026-12-31",
    image: "https://p1.img.cctv.com/cover.jpg",
    hls_url: "https://hls.cntv.kanzhun.com/playlist.m3u8?k=abc",
    column: { name: "新闻联播" },
  },
};

function mockPageAndVdn() {
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(pageHtml(PID), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(VDN_RESPONSE), { status: 200 }));
}

describe("cctv 纯函数", () => {
  it("extractPid 从 JS 变量提取 32 位 hex，兜底全文扫描", () => {
    expect(extractPid(pageHtml(PID))).toBe(PID);
    expect(extractPid('x = { pid: "abcdef0123456789abcdef0123456789" }')).toBe(
      "abcdef0123456789abcdef0123456789"
    );
    expect(extractPid("<html>no id</html>")).toBe("");
  });

  it("parseVdnResponse 解析调度接口字段", () => {
    const info = parseVdnResponse(VDN_RESPONSE);
    expect(info.title).toBe("新闻联播 2026-12-31");
    expect(info.cover).toBe("https://p1.img.cctv.com/cover.jpg");
    expect(info.hlsUrl).toContain(".m3u8");
    expect(info.column).toBe("新闻联播");
    expect(parseVdnResponse({ data: {} })).toBeNull();
    expect(parseVdnResponse(null)).toBeNull();
  });
});

describe("cctv 解析器", () => {
  it("节目页 → guid → CNTV 调度 → HLS 直链", async () => {
    mockPageAndVdn();

    const result = await cctv(
      "https://tv.cctv.com/2026/05/26/VIDElJFgf7P8XnEqtQr04Lf7260526.shtml"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("新闻联播 2026-12-31");
    expect(result.data.author).toBe("新闻联播");
    expect(result.data.url).toContain(".m3u8");
    expect(result.data.hlsUrl).toBe(result.data.url);
    // 第二跳请求 CNTV 调度接口带 pid
    expect(global.fetch.mock.calls[1][0]).toContain(`pid=${PID}`);
  });

  it("页面无视频标识 → 404", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response("<html></html>", { status: 200 }));
    const result = await cctv("https://tv.cctv.com/2026/01/01/VIDExxxx.shtml");
    expect(result.code).toBe(404);
  });

  it("调度接口无播放地址 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(pageHtml(PID), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    const result = await cctv("https://tv.cctv.com/2026/01/01/VIDExxxx.shtml");
    expect(result.code).toBe(404);
  });

  it("非央视点播域名直接拒绝", async () => {
    const result = await cctv("https://cctvnews.cctv.com/video.html");
    expect(result.code).toBe(400);
  });
});
