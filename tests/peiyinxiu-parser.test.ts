import { afterEach, describe, expect, it, vi } from "vitest";
import peiyinxiu, {
  decodeEntities,
  extractMetaContent,
  extractScriptValue,
  parseSharePage,
  toAbsoluteUrl,
} from "@/lib/parsers/peiyinxiu";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function pageResponse(html) {
  return new Response(html, { status: 200 });
}

function sampleHtml(overrides: Record<string, string> = {}) {
  const filmTitle =
    overrides.filmTitleAttr !== undefined
      ? `data-title="${overrides.filmTitleAttr}"`
      : `data-title="${overrides.filmTitle ?? "经典台词配音"}"`;
  const filmText = overrides.filmText ?? "";
  const filmUrl = overrides.filmUrl ?? "//vcdn.peiyinxiu.com/works/abc.mp4";
  const filmImg = overrides.filmImg ?? "//img.peiyinxiu.com/cover.jpg";
  const uid = overrides.uid ?? "168520";
  const author = overrides.author ?? "@声优小雅";
  return `
    <div id="wlui" data-uid="${uid}"></div>
    <div class="play-info">
      <span class="filmName" ${filmTitle}>${filmText}</span>
      <div class="athorName"><span>${author}</span></div>
      <img class="userHead" src="//img.peiyinxiu.com/avatar.jpg">
    </div>
    <script>PlayByShowplay.play({filmurl: '${filmUrl}', filmimg: '${filmImg}'});</script>`;
}

describe("peiyinxiu 纯函数", () => {
  it("decodeEntities 与 toAbsoluteUrl", () => {
    expect(decodeEntities("a&amp;b&#39;c")).toBe("a&b'c");
    expect(toAbsoluteUrl("//cdn/x.mp4")).toBe("https://cdn/x.mp4");
    expect(toAbsoluteUrl("https://cdn/x.mp4")).toBe("https://cdn/x.mp4");
    expect(toAbsoluteUrl("/relative/x.mp4")).toBe("");
    expect(toAbsoluteUrl("")).toBe("");
  });

  it("extractScriptValue 大小写不敏感并补全协议", () => {
    const html = `<script>FilmURL : '//v/x.mp4';</script>`;
    expect(extractScriptValue(html, "filmurl")).toBe("https://v/x.mp4");
    expect(extractScriptValue("<html></html>", "filmurl")).toBe("");
  });

  it("extractMetaContent 属性顺序不定也能取到", () => {
    expect(
      extractMetaContent(
        `<meta content="作品标题" property="og:title">`,
        "og:title"
      )
    ).toBe("作品标题");
    expect(
      extractMetaContent(
        `<meta property="og:image" content="https://i/c.jpg&amp;w=1">`,
        "og:image"
      )
    ).toBe("https://i/c.jpg&w=1");
    expect(extractMetaContent("<html></html>", "og:image")).toBe("");
  });

  it("parseSharePage 抽出作者/标题/视频/封面", () => {
    const page = parseSharePage(sampleHtml());
    expect(page).toEqual({
      authorId: "168520",
      title: "经典台词配音",
      author: "声优小雅",
      avatar: "https://img.peiyinxiu.com/avatar.jpg",
      videoUrl: "https://vcdn.peiyinxiu.com/works/abc.mp4",
      cover: "https://img.peiyinxiu.com/cover.jpg",
    });
  });

  it("parseSharePage：data-title 缺省取文本，cover 兜底 og:image", () => {
    const html = sampleHtml({
      filmTitleAttr: "",
      filmText: "<b>文本标题</b>",
      filmImg: "",
    }).replace(
      "</div>",
      '</div><meta property="og:image" content="https://img/og.jpg">'
    );
    const page = parseSharePage(html);
    expect(page.title).toBe("文本标题");
    expect(page.cover).toBe("https://img/og.jpg");
    expect(page.author).toBe("声优小雅");
  });
});

describe("peiyinxiu 解析器", () => {
  it("作品页内联脚本 → 无水印 MP4", async () => {
    global.fetch = vi.fn().mockResolvedValue(pageResponse(sampleHtml()));

    const result = await peiyinxiu("https://www.peiyinxiu.com/m/123456");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("经典台词配音");
    expect(result.data.author).toBe("声优小雅");
    expect(result.data.avatar).toBe("https://img.peiyinxiu.com/avatar.jpg");
    expect(result.data.url).toBe("https://vcdn.peiyinxiu.com/works/abc.mp4");
    expect(result.data.cover).toBe("https://img.peiyinxiu.com/cover.jpg");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toBe("https://www.peiyinxiu.com/m/123456");
  });

  it("无 filmurl → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(pageResponse(sampleHtml({ filmUrl: "" })));

    const result = await peiyinxiu("https://www.peiyinxiu.com/m/123456");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到视频地址");
  });

  it("非配音秀链接直接拒绝", async () => {
    expect((await peiyinxiu("https://example.com/m/1")).code).toBe(400);
    expect((await peiyinxiu("not-a-url")).code).toBe(400);
    expect(global.fetch).toBe(originalFetch);
  });

  it("页面请求失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response("", { status: 500 }));
    const result = await peiyinxiu("https://www.peiyinxiu.com/m/123456");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("HTTP 500");
  });
});
