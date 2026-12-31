import { afterEach, describe, expect, it, vi } from "vitest";
import toutiao, {
  decodeRenderData,
  findArticleInfo,
  extractVodQuery,
  pickVodUrl,
  normalizeThreadBase,
} from "@/lib/parsers/toutiao";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function renderDataHtml(articleInfo) {
  // 与生产同构：RENDER_DATA 是 URL 编码的「路径 → 页面数据」映射
  const payload = { "/m/video/": { articleInfo } };
  return `<html><script id="RENDER_DATA" type="application/json">${encodeURIComponent(
    JSON.stringify(payload)
  )}</script></html>`;
}

function mockRedirectAndPage(html, finalUrl = "https://m.toutiao.com/video/1/") {
  const redirectResp = new Response(null, { status: 302 });
  Object.defineProperty(redirectResp, "url", { value: finalUrl });
  global.fetch = vi.fn().mockResolvedValueOnce(redirectResp).mockResolvedValueOnce(new Response(html, { status: 200 }));
}

const VOD_TOKEN = Buffer.from("Action=GetPlayInfo&Version=2020&X-Amz-Signature=abc").toString("base64");

const VIDEO_INFO = {
  title: "头条视频标题",
  posterUrl: "https://p3-sign.toutiaoimg.com/cover.jpg",
  mediaUser: { name: "头条作者", avatar_url: "https://p3.toutiaoimg.com/a.jpg" },
  playAuthTokenV2: VOD_TOKEN,
};

const VOD_RESPONSE = {
  PlayInfoList: {
    PlayList: [
      { FileUrl: "https://vod.bytecdn.cn/low.mp4", Bitrate: 400, Format: "mp4" },
      { FileUrl: "https://vod.bytecdn.cn/high.mp4", Bitrate: 2000, Format: "mp4" },
    ],
  },
};

describe("toutiao 纯函数", () => {
  it("decodeRenderData 解码 URL 编码 JSON", () => {
    expect(decodeRenderData(renderDataHtml(VIDEO_INFO))).toBeTruthy();
    expect(decodeRenderData("<html></html>")).toBeNull();
    expect(decodeRenderData('<script id="RENDER_DATA">{broken</script>')).toBeNull();
  });

  it("findArticleInfo 在顶层键值映射里找 articleInfo", () => {
    const data = decodeRenderData(renderDataHtml(VIDEO_INFO));
    expect(findArticleInfo(data)?.title).toBe("头条视频标题");
    expect(findArticleInfo({ "/x/": {} })).toBeNull();
    expect(findArticleInfo(null)).toBeNull();
  });

  it("extractVodQuery 解码签名 Query 并容忍 ? 前缀", () => {
    expect(extractVodQuery(VOD_TOKEN)).toBe("Action=GetPlayInfo&Version=2020&X-Amz-Signature=abc");
    expect(extractVodQuery(Buffer.from("?Action=x").toString("base64"))).toBe("Action=x");
    expect(extractVodQuery(Buffer.from("not-a-query").toString("base64"))).toBe("");
    expect(extractVodQuery("")).toBe("");
  });

  it("pickVodUrl 按 Bitrate 降序选最高清晰度 MP4", () => {
    expect(pickVodUrl(VOD_RESPONSE)).toBe("https://vod.bytecdn.cn/high.mp4");
    expect(pickVodUrl({ PlayList: [] })).toBe("");
    expect(pickVodUrl(null)).toBe("");
  });

  it("normalizeThreadBase 归一化微头条 threadBase", () => {
    const n = normalizeThreadBase(
      {
        content: "<p>微头条正文</p>",
        largeImageList: [{ url: "https://p3.toutiaoimg.com/1.jpg" }, "https://p3.toutiaoimg.com/2.jpg"],
        user: { info: { name: "微头条作者", avatarUrl: "https://p3.toutiaoimg.com/u.jpg" } },
      },
      "随手记录一下 -今日头条"
    );
    expect(n.title).toBe("随手记录一下");
    expect(n.author).toBe("微头条作者");
    expect(n.images).toEqual(["https://p3.toutiaoimg.com/1.jpg", "https://p3.toutiaoimg.com/2.jpg"]);
    expect(n.content).toBe("<p>微头条正文</p>");
    expect(normalizeThreadBase(null)).toBeNull();
  });
});

describe("toutiao 解析器", () => {
  it("短链跟随 → RENDER_DATA → VOD 调度返回最高码率 MP4", async () => {
    mockRedirectAndPage(renderDataHtml(VIDEO_INFO));
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify(VOD_RESPONSE), { status: 200 }));

    const result = await toutiao("https://m.toutiao.com/is/fLrXD62Zo2U/");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("头条视频标题");
    expect(result.data.author).toBe("头条作者");
    expect(result.data.cover).toBe("https://p3-sign.toutiaoimg.com/cover.jpg");
    expect(result.data.url).toBe("https://vod.bytecdn.cn/high.mp4");
    // 第 3 次请求是 VOD 调度接口，Query 用解码后的 token
    expect(global.fetch.mock.calls[2][0]).toContain("Action=GetPlayInfo");
  });

  it("微头条 → threadBase 图集", async () => {
    const articleInfo = {
      articleType: "weitoutiao",
      seoTDK: { title: "出门踏青 -今日头条" },
      thread: {
        threadBase: {
          content: "出门踏青",
          largeImageList: [{ url: "https://p3.toutiaoimg.com/p1.jpg" }],
          user: { info: { name: "路人甲", avatarUrl: "https://p3.toutiaoimg.com/u.jpg" } },
        },
      },
    };
    mockRedirectAndPage(renderDataHtml(articleInfo));

    const result = await toutiao("https://m.toutiao.com/w/123/");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("出门踏青");
    expect(result.data.url).toBe("https://p3.toutiaoimg.com/p1.jpg");
    expect(result.data.images).toEqual(["https://p3.toutiaoimg.com/p1.jpg"]);
  });

  it("token 存在但 VOD 调度失败 → 明确失败", async () => {
    mockRedirectAndPage(renderDataHtml(VIDEO_INFO));
    global.fetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const result = await toutiao("https://m.toutiao.com/is/abc/");

    expect(result.code).toBe(404);
    expect(result.msg).toContain("VOD");
  });

  it("页面无 articleInfo → 404", async () => {
    mockRedirectAndPage("<html>空页面</html>");
    const result = await toutiao("https://m.toutiao.com/is/abc/");
    expect(result.code).toBe(404);
  });

  it("非头条链接直接拒绝", async () => {
    const result = await toutiao("https://example.com/video/1");
    expect(result.code).toBe(400);
  });
});
