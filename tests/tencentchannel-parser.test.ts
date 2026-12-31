import { afterEach, describe, expect, it, vi } from "vitest";
import tencentchannel, {
  extractLdJson,
  pickLdMetadata,
  extractOgMeta,
  extractVideoUrl,
  extractPoster,
  extractGuildName,
  cleanText,
  cleanUrl,
  isEdgeOneChallenge,
} from "@/lib/parsers/tencentchannel";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function htmlResponse(body) {
  return new Response(body, { status: 200 });
}

describe("tencentchannel 纯函数", () => {
  it("extractLdJson 提取 ld+json 块并跳过非法块", () => {
    const docs = extractLdJson(
      `<script type="application/ld+json">{"headline":"标题"}</script>` +
        `<script type="application/ld+json">not-json</script>` +
        `<script>console.log(1)</script>`
    );
    expect(docs).toEqual([{ headline: "标题" }]);
    expect(extractLdJson("<html></html>")).toEqual([]);
  });

  it("pickLdMetadata 首出现者优先并跳过非对象字段", () => {
    const meta = pickLdMetadata([
      {
        headline: "第一条",
        author: { name: "作者A", url: "https:\/\/p\/a.jpg" },
        video: { contentUrl: "https:\/\/v\/1.mp4", thumbnailUrl: "https:\/\/p\/c.jpg" },
      },
      { headline: "第二条", video: { contentUrl: "https://v/2.mp4" } },
    ]);
    expect(meta).toEqual({
      title: "第一条",
      author: "作者A",
      avatar: "https://p/a.jpg",
      videoUrl: "https://v/1.mp4",
      coverUrl: "https://p/c.jpg",
    });
    // 非对象 author 字段被安全跳过
    expect(pickLdMetadata([{ author: "字符串作者" }]).author).toBe("");
  });

  it("extractOgMeta / extractVideoUrl / extractPoster 兜底提取", () => {
    const html =
      `<meta property="og:title" content="OG标题" />` +
      `<meta property="og:image" content="https://p/og.jpg&amp;sig=1" />` +
      `<video src="https://qchannelvideo.photo.qq.com/x.mp4?sign=1">` +
      `"poster":{"nick":"张三","avatar":"https://p/u.jpg"}`;
    expect(extractOgMeta(html)).toEqual({ title: "OG标题", cover: "https://p/og.jpg&sig=1" });
    expect(extractVideoUrl(html)).toBe("https://qchannelvideo.photo.qq.com/x.mp4?sign=1");
    expect(extractPoster(html)).toEqual({ nick: "张三", avatar: "https://p/u.jpg" });
    // contentUrl JSON 兜底
    expect(extractVideoUrl('"contentUrl":"https://v/qchannelvideo/a.mp4"')).toBe(
      "https://v/qchannelvideo/a.mp4"
    );
    expect(extractVideoUrl("<html></html>")).toBe("");
  });

  it("extractGuildName 拆频道名", () => {
    expect(extractGuildName("帖子名｜我的频道｜腾讯频道")).toBe("我的频道");
    expect(extractGuildName("普通标题")).toBe("");
  });

  it("cleanText / cleanUrl 反转义", () => {
    expect(cleanText("&#26469;&#33258;手机端")).toBe("来自手机端");
    expect(cleanText(" a&amp;b&nbsp;c ")).toBe("a&b c");
    expect(cleanUrl("https:\\/\\/v\\/x.mp4")).toBe("https://v/x.mp4");
    expect(cleanUrl(null)).toBe("");
  });

  it("isEdgeOneChallenge 识别 WAF 挑战页", () => {
    expect(isEdgeOneChallenge("window.EO-Bot-Js-Token")).toBe(true);
    expect(isEdgeOneChallenge("<html>正文</html>")).toBe(false);
  });
});

describe("tencentchannel 解析器", () => {
  it("ld+json 结构化数据 → 视频直链", async () => {
    const ld = {
      headline: "频道帖子标题",
      author: { name: "频道作者", url: "https://p/author.jpg" },
      video: {
        contentUrl: "https://qchannelvideo.photo.qq.com/v.mp4?sign=abc",
        thumbnailUrl: "https://p/cover.jpg",
      },
    };
    const html = `<html><script type="application/ld+json">${JSON.stringify(ld)}</script></html>`;
    global.fetch = vi.fn().mockResolvedValue(htmlResponse(html));

    const result = await tencentchannel("https://pd.qq.com/s/9df0az124?b=2");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("频道帖子标题");
    expect(result.data.author).toBe("频道作者");
    expect(result.data.avatar).toBe("https://p/author.jpg");
    expect(result.data.cover).toBe("https://p/cover.jpg");
    expect(result.data.url).toBe("https://qchannelvideo.photo.qq.com/v.mp4?sign=abc");
    // 请求带 PC UA 与 pd.qq.com Referer
    expect(global.fetch.mock.calls[0][1].headers["User-Agent"]).toContain("Chrome");
    expect(global.fetch.mock.calls[0][1].headers.Referer).toBe("https://pd.qq.com/");
  });

  it("无 ld+json 时 og meta + video 标签兜底", async () => {
    const html =
      `<meta property="og:title" content="兜底标题｜频道名｜腾讯频道" />` +
      `<meta property="og:image" content="https://p/og.jpg" />` +
      `<video src="https://qchannelvideo.photo.qq.com/fallback.mp4"></video>`;
    global.fetch = vi.fn().mockResolvedValue(htmlResponse(html));

    const result = await tencentchannel("https://pd.qq.com/s/abc");

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("兜底标题｜频道名｜腾讯频道");
    expect(result.data.cover).toBe("https://p/og.jpg");
    expect(result.data.url).toBe("https://qchannelvideo.photo.qq.com/fallback.mp4");
  });

  it("EdgeOne WAF 挑战页 → 429", async () => {
    global.fetch = vi.fn().mockResolvedValue(htmlResponse("EO-Bot-Js-Token challenge"));

    const result = await tencentchannel("https://pd.qq.com/s/waf");
    expect(result.code).toBe(429);
    expect(result.msg).toContain("人机验证");
  });

  it("页面无视频 → 404", async () => {
    global.fetch = vi.fn().mockResolvedValue(htmlResponse("<meta property=\"og:title\" content=\"纯文字帖\" />"));

    const result = await tencentchannel("https://pd.qq.com/s/empty");
    expect(result.code).toBe(404);
  });

  it("页面请求失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response("err", { status: 500 }));
    const result = await tencentchannel("https://pd.qq.com/s/err");
    expect(result.code).toBe(400);
  });

  it("非腾讯频道链接 / 非法输入 → 400", async () => {
    expect((await tencentchannel("https://v.douyin.com/abc")).code).toBe(400);
    expect((await tencentchannel("not-a-url")).code).toBe(400);
    expect((await tencentchannel(123)).code).toBe(400);
  });
});
