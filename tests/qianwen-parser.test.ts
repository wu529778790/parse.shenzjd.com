import { afterEach, describe, expect, it, vi } from "vitest";
import qianwen, {
  isQianwenUrl,
  extractShareInfo,
  isVideoUrl,
  isImageUrl,
  deepExtractMedia,
  extractFromData,
  extractInitialProps,
  unwrapInitialData,
} from "@/lib/parsers/qianwen";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

const CHAT_URL =
  "https://qianwen.my.cn/share/chat/84c5660504a44063bec11136615b9256?biz_id=ai_qwen";
const STUDIO_URL =
  "https://activity.qianwen.com/r/ai-studio-mobile/qwen-external-share?shareId=ZeeOedXncnGlElkluRMA&authorId=OjTAcGHgZgye";

describe("qianwen 纯函数", () => {
  it("isQianwenUrl / extractShareInfo", () => {
    expect(isQianwenUrl(CHAT_URL)).toBe(true);
    expect(isQianwenUrl(STUDIO_URL)).toBe(true);
    expect(isQianwenUrl("https://example.com/x")).toBe(false);

    expect(extractShareInfo(CHAT_URL)).toEqual({
      shareId: "84c5660504a44063bec11136615b9256",
      bizId: "ai_qwen",
    });
    expect(extractShareInfo(STUDIO_URL)).toEqual({
      shareId: "ZeeOedXncnGlElkluRMA",
      bizId: "ai_qwen",
    });
    expect(extractShareInfo("https://qianwen.my.cn/x?share_id=abc&biz_id=art")).toEqual({
      shareId: "abc",
      bizId: "art",
    });
  });

  it("isVideoUrl / isImageUrl 按扩展名与路径段归类", () => {
    expect(isVideoUrl("https://a/x.mp4?sign=1")).toBe(true);
    expect(isVideoUrl("https://a/oss/video/abc")).toBe(true);
    expect(isVideoUrl("https://a/x.jpg")).toBe(false);
    expect(isImageUrl("https://a/x.png?x-oss-process=1")).toBe(true);
    expect(isImageUrl("https://a/x.mp4")).toBe(false);
    expect(isImageUrl("not url")).toBe(false);
  });

  it("deepExtractMedia 深递归归类并去重", () => {
    const { videos, images } = deepExtractMedia({
      a: { downloadUrl: "https://a/v1.mp4?x=1\\u0026y=2" },
      b: [
        { url: "https://a/v1.mp4?x=1&y=2" },
        { playUrl: "https://a/i1.jpg" },
        { other: "https://a/v2.mp4" },
      ],
    });
    expect(videos).toEqual(["https://a/v1.mp4?x=1&y=2"]);
    expect(images).toEqual(["https://a/i1.jpg"]);
  });

  it("extractFromData：标题回退链、creator 作者、无水印原图优先", () => {
    const fields = extractFromData({
      session: {
        title: "",
        record_list: [
          {
            query: { content: "画一只猫" },
            request_messages: [{ content: "画一只猫备选" }],
          },
        ],
      },
      creator: { nick: "创作者", authorId: 42, avatar: "https://a/a.jpg" },
      images: [
        { url: "https://a/raw.png", downloadUrl: "https://a/wm.png" },
        { downloadUrl: "https://a/only-wm.png" },
        "https://a/plain.jpg",
      ],
    });
    expect(fields.title).toBe("画一只猫");
    expect(fields.author).toBe("创作者");
    expect(fields.authorId).toBe("42");
    expect(fields.avatar).toBe("https://a/a.jpg");
    expect(fields.images).toEqual(["https://a/raw.png", "https://a/only-wm.png", "https://a/plain.jpg"]);
    expect(fields.videos).toEqual([]);
  });

  it("extractFromData：playInfo 视频优先，其余深递归兜底", () => {
    const fields = extractFromData({
      playInfo: { url: "https://a/main.mp4" },
      nested: { downloadUrl: "https://a/deep.mp4" },
    });
    expect(fields.videos).toEqual(["https://a/main.mp4"]);
    expect(fields.images).toEqual([]);
  });

  it("extractInitialProps / unwrapInitialData 双重编码", () => {
    const props = { initialData: encodeURIComponent(JSON.stringify({ data: { title: "老版" } })) };
    const html = `<script>window.__INITIAL_PROPS__ = ${JSON.stringify(props)};</script>`;
    const parsed = extractInitialProps(html);
    expect(unwrapInitialData(parsed.initialData)).toEqual({ title: "老版" });
    expect(extractInitialProps("<html></html>")).toBeNull();
    expect(unwrapInitialData("not json")).toBeNull();
    expect(unwrapInitialData({ title: "无 data 包装" })).toEqual({ title: "无 data 包装" });
  });
});

describe("qianwen 解析器", () => {
  it("SPA API → 图集无水印原图直链", async () => {
    const data = {
      title: "AI 画图",
      session: {},
      creator: { nick: "小七" },
      images: [{ url: "https://cdn.qianwen.com/raw1.png" }, { url: "https://cdn.qianwen.com/raw2.png" }],
    };
    global.fetch = vi.fn().mockResolvedValue(apiResponse({ code: 0, data }));

    const result = await qianwen(CHAT_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("AI 画图");
    expect(result.data.author).toBe("小七");
    expect(result.data.url).toBe("https://cdn.qianwen.com/raw1.png");
    expect(result.data.images).toHaveLength(2);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://chat2-api.qianwen.com/api/v1/share/info?pr=qwen&fr=mac");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      share_id: "84c5660504a44063bec11136615b9256",
      biz_id: "ai_qwen",
    });
  });

  it("API 无媒体时回退 HTML __INITIAL_PROPS__（双重编码）→ 视频", async () => {
    const data = { title: "AI 视频", playInfo: { url: "https://cdn.qianwen.com/v.mp4" } };
    const props = { initialData: encodeURIComponent(JSON.stringify({ data })) };
    const html = `<html><script>window.__INITIAL_PROPS__ = ${JSON.stringify(props)};</script></html>`;
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 500, data: null }))
      .mockResolvedValueOnce(new Response(html, { status: 200 }));

    const result = await qianwen(CHAT_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("AI 视频");
    expect(result.data.url).toBe("https://cdn.qianwen.com/v.mp4");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("API 挂掉 + 页面无 SSR 数据 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 0, data: { session: {} } }))
      .mockResolvedValueOnce(new Response("<html>纯客户端渲染</html>", { status: 200 }));

    const result = await qianwen(CHAT_URL);
    expect(result.code).toBe(404);
  });

  it("无 shareId 的长链直接走 HTML SSR", async () => {
    const noShareUrl =
      "https://activity.qianwen.com/r/ai-studio-mobile/qwen-external-share?authorId=OjTAcGHgZgye";
    const props = { initialData: { data: { title: "Studio", images: [{ url: "https://a/x.png" }] } } };
    const html = `<html><script>window.__INITIAL_PROPS__ = ${JSON.stringify(props)};</script></html>`;
    global.fetch = vi.fn().mockResolvedValue(new Response(html, { status: 200 }));

    const result = await qianwen(noShareUrl);

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("Studio");
    expect(result.data.url).toBe("https://a/x.png");
    // 未提取到 shareId 时不请求 API
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toBe(noShareUrl);
  });

  it("非通义千问链接直接拒绝", async () => {
    const result = await qianwen("https://example.com/share/x");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("通义千问");
  });
});
