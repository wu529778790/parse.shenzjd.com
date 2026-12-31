import { afterEach, describe, expect, it, vi } from "vitest";
import zhihu, {
  extractContentId,
  getInitialData,
  extractHtmlImages,
  pickVideoUrl,
  buildImageList,
  getOgFallback,
} from "@/lib/parsers/zhihu";

const originalFetch = global.fetch;
const originalEnv = process.env.ZHIHU_COOKIE;
afterEach(() => {
  global.fetch = originalFetch;
  if (originalEnv === undefined) delete process.env.ZHIHU_COOKIE;
  else process.env.ZHIHU_COOKIE = originalEnv;
});

function initialDataHtml(data) {
  return `<html><script id="js-initialData" type="text/json">${JSON.stringify(
    data
  )}</script></html>`;
}

function mockPage(html, { status = 200 } = {}) {
  global.fetch = vi.fn().mockResolvedValue(new Response(html, { status }));
}

describe("zhihu 链接形态识别", () => {
  it("识别 article / answer / zvideo / pin", () => {
    expect(extractContentId("https://zhuanlan.zhihu.com/p/262266851")).toEqual({
      type: "article",
      id: "262266851",
    });
    expect(
      extractContentId("https://www.zhihu.com/question/123/answer/456")
    ).toEqual({ type: "answer", id: "456" });
    expect(extractContentId("https://www.zhihu.com/zvideo/789")).toEqual({
      type: "zvideo",
      id: "789",
    });
    expect(extractContentId("https://www.zhihu.com/pin/111")).toEqual({
      type: "pin",
      id: "111",
    });
    expect(extractContentId("https://www.zhihu.com/p/262266851")).toEqual({
      type: "article",
      id: "262266851",
    });
  });

  it("无法识别的路径返回 null", () => {
    expect(extractContentId("https://www.zhihu.com/people/xxx")).toBeNull();
    expect(extractContentId("not a url")).toBeNull();
  });
});

describe("zhihu 纯函数", () => {
  it("pickVideoUrl 按体积降序取最高码率 MP4", () => {
    const playlist = [
      { url: "https://v.zhihu.com/sd.mp4", size: 1000, format: "mp4" },
      { url: "https://v.zhihu.com/hd.mp4", size: 5000, format: "mp4" },
    ];
    expect(pickVideoUrl(playlist)).toBe("https://v.zhihu.com/hd.mp4");
    expect(pickVideoUrl([{ url: "javascript:0" }])).toBe("");
    expect(pickVideoUrl([])).toBe("");
  });

  it("extractHtmlImages 收集 data-original 原图并过滤小图", () => {
    const html = `<img data-original="https://pic1.zhimg.com/v2-a_r.jpg"><img data-actualsrc="https://pic1.zhimg.com/v2-a_b.jpg"><img src="https://pic2.zhimg.com/v2-b_r.jpg">`;
    expect(extractHtmlImages(html)).toEqual([
      "https://pic1.zhimg.com/v2-a_r.jpg",
      "https://pic2.zhimg.com/v2-b_r.jpg",
    ]);
  });

  it("buildImageList 题图置顶 + 去重", () => {
    expect(
      buildImageList("https://pic1.zhimg.com/title.jpg", '<img src="https://pic1.zhimg.com/title.jpg"><img src="https://pic2.zhimg.com/b.jpg">')
    ).toEqual(["https://pic1.zhimg.com/title.jpg", "https://pic2.zhimg.com/b.jpg"]);
  });

  it("getOgFallback 支持 content 在前的 meta 写法", () => {
    const html = `<meta content="视频标题" property="og:title"><meta property="og:video" content="https://v.zhihu.com/x.mp4">`;
    const og = getOgFallback(html);
    expect(og.title).toBe("视频标题");
    expect(og.video).toBe("https://v.zhihu.com/x.mp4");
  });

  it("getInitialData 对损坏 JSON 返回 null", () => {
    expect(getInitialData('<script id="js-initialData">{broken</script>')).toBeNull();
    expect(getInitialData("<html></html>")).toBeNull();
  });
});

describe("zhihu 解析器", () => {
  it("专栏文章 → 题图 + 正文原图图集", async () => {
    const data = {
      data: {
        article: {
          title: "一篇专栏",
          excerpt: "<p>摘要<b>加粗</b></p>",
          titleImage: "https://pic1.zhimg.com/title_r.jpg",
          author: { name: "作者甲", avatarUrl: "https://pic.zhimg.com/a.jpg" },
          content: '<img data-original="https://pic1.zhimg.com/body_r.jpg">',
        },
      },
    };
    mockPage(initialDataHtml(data));

    const result = await zhihu("https://zhuanlan.zhihu.com/p/123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("一篇专栏");
    expect(result.data.author).toBe("作者甲");
    expect(result.data.desc).toBe("摘要加粗");
    expect(result.data.images).toEqual([
      "https://pic1.zhimg.com/title_r.jpg",
      "https://pic1.zhimg.com/body_r.jpg",
    ]);
    expect(result.data.url).toBe("https://pic1.zhimg.com/title_r.jpg");
  });

  it("知乎视频 → playlist 最高码率 MP4", async () => {
    const data = {
      data: {
        zvideo: {
          title: "知乎视频",
          description: "说明",
          thumbnail: "https://pic1.zhimg.com/cover.jpg",
          author: { name: "视频作者", avatarUrl: "https://pic.zhimg.com/v.jpg" },
          video: {
            playlist: [
              { url: "https://v.zhihu.com/low.mp4", size: 100, format: "mp4" },
              { url: "https://v.zhihu.com/high.mp4", size: 900, format: "mp4" },
            ],
          },
        },
      },
    };
    mockPage(initialDataHtml(data));

    const result = await zhihu("https://www.zhihu.com/zvideo/123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v.zhihu.com/high.mp4");
    expect(result.data.cover).toBe("https://pic1.zhimg.com/cover.jpg");
  });

  it("想法 → 图集 + 文本", async () => {
    const data = {
      data: {
        pin: {
          content: [
            { type: "text", content: "随手拍" },
            { type: "image", image: { rawUrl: "https://pic1.zhimg.com/pin1_r.jpg" } },
            { type: "image", image: { originalUrl: "https://pic1.zhimg.com/pin2_r.jpg" } },
          ],
          author: { name: "想法作者", avatarUrl: "" },
        },
      },
    };
    mockPage(initialDataHtml(data));

    const result = await zhihu("https://www.zhihu.com/pin/123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("随手拍");
    expect(result.data.images).toEqual([
      "https://pic1.zhimg.com/pin1_r.jpg",
      "https://pic1.zhimg.com/pin2_r.jpg",
    ]);
  });

  it("initialData 缺失时 OG 兜底（内嵌视频）", async () => {
    mockPage(
      `<html><meta property="og:title" content="兜底标题"><meta property="og:video" content="https://v.zhihu.com/og.mp4"><meta property="og:image" content="https://pic1.zhimg.com/og.jpg"></html>`
    );

    const result = await zhihu("https://www.zhihu.com/zvideo/123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("兜底标题");
    expect(result.data.url).toBe("https://v.zhihu.com/og.mp4");
    expect(result.data.cover).toBe("https://pic1.zhimg.com/og.jpg");
  });

  it("403 风控提示配置 ZHIHU_COOKIE", async () => {
    mockPage("forbidden", { status: 403 });
    const result = await zhihu("https://www.zhihu.com/zvideo/123");
    expect(result.code).toBe(403);
    expect(result.msg).toContain("ZHIHU_COOKIE");
  });

  it("配置了 ZHIHU_COOKIE 时随请求携带", async () => {
    process.env.ZHIHU_COOKIE = "z_c0=abc";
    mockPage(initialDataHtml({ data: {} }));

    await zhihu("https://www.zhihu.com/zvideo/123");

    expect(global.fetch.mock.calls[0][1].headers.Cookie).toBe("z_c0=abc");
  });

  it("无媒体的页面 → 404", async () => {
    mockPage("<html>没有数据</html>");
    const result = await zhihu("https://www.zhihu.com/zvideo/123");
    expect(result.code).toBe(404);
  });

  it("非知乎链接直接拒绝", async () => {
    const result = await zhihu("https://example.com/p/123");
    expect(result.code).toBe(400);
  });
});
