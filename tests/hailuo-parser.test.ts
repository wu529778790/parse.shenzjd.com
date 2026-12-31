import { afterEach, describe, expect, it, vi } from "vitest";
import hailuo, {
  isHailuoUrl,
  extractShareId,
  extractFlightChunks,
  findKeyInTree,
  pickVideoUrl,
  applyVideoAsset,
  extractLdJsonVideo,
  extractFlightVideoAsset,
} from "@/lib/parsers/hailuo";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function pageResponse(html) {
  return new Response(html, { status: 200 });
}

/** 构造含 Flight 流式块的分享页 HTML */
function flightHtml(asset) {
  const payload = `2:{"videoAsset":${JSON.stringify(asset)}}`;
  const escaped = JSON.stringify(payload);
  return `<html><script>self.__next_f.push([1,${escaped}])</script></html>`;
}

const FULL_ASSET = {
  id: 123,
  title: "",
  desc: "一只赛博朋克风格的橘猫",
  videoURLs: {
    downloadURLWithAIWatermark: "https://cdn.hailuoai.com/v1/clean.mp4",
    downloadURLWithHailuoWatermark: "https://cdn.hailuoai.com/v1/branded.mp4",
  },
  downloadURL: "https://cdn.hailuoai.com/v1/download.mp4",
  videoURL: "https://cdn.hailuoai.com/v1/play.mp4",
  coverURL: "https://cdn.hailuoai.com/cover.jpg",
  promptImgURL: "https://cdn.hailuoai.com/prompt.jpg",
  userIDStr: "10086",
  originFiles: [
    { url: "https://cdn.hailuoai.com/ref1.jpg" },
    { coverUrl: "https://cdn.hailuoai.com/ref2.jpg" },
    { url: "https://cdn.hailuoai.com/ref1.jpg" },
  ],
};

describe("hailuo 纯函数", () => {
  it("isHailuoUrl / extractShareId", () => {
    expect(isHailuoUrl("https://hailuoai.com/share/ai-video/123?source-scene=shared")).toBe(true);
    expect(isHailuoUrl("https://hailuoai.video/share/ai-video/abc")).toBe(true);
    expect(isHailuoUrl("https://example.com/share/ai-video/abc")).toBe(false);
    expect(isHailuoUrl("not a url")).toBe(false);
    expect(extractShareId("https://hailuoai.com/share/ai-video/abc123?x=1")).toBe("abc123");
    expect(extractShareId("https://hailuoai.com/home")).toBe("");
  });

  it("extractFlightChunks 解码 JSON 转义", () => {
    const html = `<script>self.__next_f.push([1,"3:{\\\"a\\\":1}"])</script>`;
    expect(extractFlightChunks(html)).toEqual(['3:{"a":1}']);
    expect(extractFlightChunks("<html></html>")).toEqual([]);
  });

  it("findKeyInTree 递归定位目标 key", () => {
    const tree = { a: [{ b: { videoAsset: { id: 1 } } }], c: 2 };
    expect(findKeyInTree(tree, "videoAsset")).toEqual({ id: 1 });
    expect(findKeyInTree({ a: 1 }, "videoAsset")).toBeNull();
    expect(findKeyInTree(null, "videoAsset")).toBeNull();
  });

  it("pickVideoUrl 按去水印优先级择优", () => {
    expect(pickVideoUrl(FULL_ASSET)).toBe("https://cdn.hailuoai.com/v1/clean.mp4");
    expect(
      pickVideoUrl({ videoURLs: {}, downloadURL: "https://x/d.mp4", videoURL: "https://x/p.mp4" })
    ).toBe("https://x/d.mp4");
    expect(pickVideoUrl({ videoURL: "https://x/p.mp4" })).toBe("https://x/p.mp4");
    expect(pickVideoUrl({ videoURLs: { downloadURLWithHailuoWatermark: "https://x/b.mp4" } })).toBe(
      "https://x/b.mp4"
    );
    expect(pickVideoUrl({})).toBe("");
  });

  it("applyVideoAsset 拆字段并合并参考图", () => {
    const fields = applyVideoAsset(FULL_ASSET);
    expect(fields.videoUrl).toBe("https://cdn.hailuoai.com/v1/clean.mp4");
    expect(fields.cover).toBe("https://cdn.hailuoai.com/cover.jpg");
    expect(fields.author).toBe("10086");
    expect(fields.images).toEqual([
      "https://cdn.hailuoai.com/ref1.jpg",
      "https://cdn.hailuoai.com/ref2.jpg",
    ]);
  });

  it("extractLdJsonVideo 提取 VideoObject（含 @graph 包裹）", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@graph": [{ "@type": "VideoObject", name: "标题", contentUrl: "https://x/v.mp4" }],
    })}</script>`;
    const ld = extractLdJsonVideo(html);
    expect(ld?.name).toBe("标题");
    expect(extractLdJsonVideo("<html></html>")).toBeNull();
    expect(
      extractLdJsonVideo(`<script type="application/ld+json">{bad json}</script>`)
    ).toBeNull();
  });

  it("extractFlightVideoAsset 支持流式块与 HTML 正则兜底", () => {
    expect(extractFlightVideoAsset(flightHtml(FULL_ASSET))).toEqual(FULL_ASSET);
    const regexHtml = `<script>var s = {"videoAsset":{"id":9,"videoURL":"https://x/v.mp4"},"other":1}];</script>`;
    expect(extractFlightVideoAsset(regexHtml)?.id).toBe(9);
    expect(extractFlightVideoAsset("<html></html>")).toBeNull();
  });
});

describe("hailuo 解析器", () => {
  it("Flight videoAsset → 去品牌大标直链 + Prompt 描述", async () => {
    global.fetch = vi.fn().mockResolvedValue(pageResponse(flightHtml(FULL_ASSET)));

    const result = await hailuo("https://hailuoai.com/share/ai-video/123?source-scene=shared");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("一只赛博朋克风格的橘猫");
    expect(result.data.desc).toBe("一只赛博朋克风格的橘猫");
    expect(result.data.author).toBe("10086");
    expect(result.data.cover).toBe("https://cdn.hailuoai.com/cover.jpg");
    expect(result.data.url).toBe("https://cdn.hailuoai.com/v1/clean.mp4");
    expect(result.data.images).toHaveLength(2);
    // 页面请求带桌面 UA
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://hailuoai.com/share/ai-video/123?source-scene=shared");
    expect(init.headers["User-Agent"]).toMatch(/Chrome/);
  });

  it("videoAsset 缺下载直链 → 404", async () => {
    const asset = { id: 1, title: "无视频", videoURLs: { downloadURLWithAIWatermark: null } };
    global.fetch = vi.fn().mockResolvedValue(pageResponse(flightHtml(asset)));

    const result = await hailuo("https://hailuoai.com/share/ai-video/123");
    expect(result.code).toBe(404);
  });

  it("Flight 块缺失时回退 JSON-LD VideoObject", async () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "VideoObject",
      name: "LD标题",
      description: "LD描述",
      contentUrl: "https://cdn.hailuoai.com/ld.mp4",
      thumbnailUrl: "https://cdn.hailuoai.com/ld.jpg",
      author: { name: "LD作者" },
    })}</script>`;
    global.fetch = vi.fn().mockResolvedValue(pageResponse(html));

    const result = await hailuo("https://hailuoai.com/share/ai-video/123");

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://cdn.hailuoai.com/ld.mp4");
    expect(result.data.title).toBe("LD标题");
    expect(result.data.author).toBe("LD作者");
  });

  it("既无 videoAsset 也无 JSON-LD → 404", async () => {
    global.fetch = vi.fn().mockResolvedValue(pageResponse("<html><body>404</body></html>"));

    const result = await hailuo("https://hailuoai.com/share/ai-video/123");
    expect(result.code).toBe(404);
  });

  it("HTTP 失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));

    const result = await hailuo("https://hailuoai.com/share/ai-video/123");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("403");
  });

  it("非海螺AI链接直接拒绝", async () => {
    const result = await hailuo("https://hailuoai.com/other/page");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("海螺AI");
  });
});
