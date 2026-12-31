import { afterEach, describe, expect, it, vi } from "vitest";
import quarkai, {
  deepExtractMedia,
  extractInitialProps,
  extractQuarkMedia,
  extractShareId,
  isImageUrl,
  isVideoUrl,
  unwrapInitialData,
} from "@/lib/parsers/quarkai";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const SHARE_URL =
  "https://act.quark.cn/apps/sharepages/routes/share?biz_id=ai_chat_v2&share_id=3aeb87e5f7214ecbb54881903cd02a23";

function pageHtml(propsObject) {
  return `<html><script>window.__INITIAL_PROPS__ = ${JSON.stringify(propsObject)};</script></html>`;
}

function mockPage(html) {
  global.fetch = vi.fn().mockResolvedValueOnce(new Response(html, { status: 200 }));
}

describe("quarkai 纯函数", () => {
  it("extractShareId 识别 query 与 /share/chat/ 路径", () => {
    expect(extractShareId(SHARE_URL)).toBe("3aeb87e5f7214ecbb54881903cd02a23");
    expect(extractShareId("https://h5.quark.cn/apps/share?shareId=abc123")).toBe("abc123");
    expect(extractShareId("https://quark.cn/share/chat/xY_z-9")).toBe("xY_z-9");
    expect(extractShareId("https://quark.cn/other")).toBe("");
    expect(extractShareId("bad")).toBe("");
  });

  it("extractInitialProps 括号配对，字符串内花括号不截断", () => {
    const props = extractInitialProps(
      `<script>window.__INITIAL_PROPS__ = {"a":{"b":"用 {curly} 测试"},"c":1};</script>`
    );
    expect(props).toEqual({ a: { b: "用 {curly} 测试" }, c: 1 });
    expect(extractInitialProps("<html></html>")).toBeNull();
    expect(extractInitialProps("window.__INITIAL_PROPS__ = [1,2]")).toBeNull();
  });

  it("unwrapInitialData 解包 data 字段与百分号编码字符串", () => {
    expect(unwrapInitialData({ initialData: { data: { title: "内层" } } })).toEqual({
      title: "内层",
    });
    expect(
      unwrapInitialData({
        initialData: `%7B%22data%22%3A%7B%22title%22%3A%22%E7%BC%96%E7%A0%81%22%7D%7D`,
      })
    ).toEqual({ title: "编码" });
    expect(unwrapInitialData({ initialData: { notData: 1 } })).toEqual({ notData: 1 });
    expect(unwrapInitialData({})).toBeNull();
    expect(unwrapInitialData({ initialData: "not-json" })).toBeNull();
  });

  it("isVideoUrl / isImageUrl 按后缀与路径分类，容忍 \\u0026 转义", () => {
    expect(isVideoUrl("https://v/a.mp4?sign=1")).toBe(true);
    expect(isVideoUrl("https://v/a.webm")).toBe(true);
    expect(isVideoUrl("https://v/alivc/upload/video/abc")).toBe(true);
    expect(isVideoUrl("https://i/a.jpg")).toBe(false);
    expect(isImageUrl("https://i/a.PNG")).toBe(true);
    expect(isImageUrl("https://i/a.webp")).toBe(true);
    expect(isImageUrl("https://v/a.mp4")).toBe(false);
    expect(isVideoUrl("https://v/a.mp4\\u0026sign=2")).toBe(true);
    expect(isImageUrl("not-url")).toBe(false);
  });

  it("deepExtractMedia 只认 url/downloadUrl/playUrl 键名并去重保序", () => {
    const { videos, images } = deepExtractMedia({
      nested: {
        url: "https://v/first.mp4",
        list: [
          { downloadUrl: "https://i/one.png", other: "https://v/ignored.avi" },
          { url: "https://v/first.mp4" },
        ],
        playUrl: "https://i/two.jpg",
      },
    });
    expect(videos).toEqual(["https://v/first.mp4"]);
    expect(images).toEqual(["https://i/one.png", "https://i/two.jpg"]);
  });

  it("extractQuarkMedia 直接字段与深度兜底合并去重，标题多级回落", () => {
    const media = extractQuarkMedia({
      session: {
        title: "会话标题",
        record_list: [{ query: { content: "提示词提问" } }],
      },
      creator: { nick: "夸克用户", avatar: "https://a/u.png" },
      content: { creator: { nick: "备用作者" } },
      images: [{ url: "https://i/1.jpg" }, "https://i/2.png"],
      playInfo: { url: "https://v/main.mp4" },
      deep: { url: "https://i/1.jpg" },
    });
    expect(media.title).toBe("会话标题");
    expect(media.author).toBe("夸克用户");
    expect(media.avatar).toBe("https://a/u.png");
    expect(media.images).toEqual(["https://i/1.jpg", "https://i/2.png"]);
    expect(media.videos).toEqual(["https://v/main.mp4"]);
  });

  it("extractQuarkMedia 标题回落 record_list.query 与 request_messages", () => {
    expect(extractQuarkMedia({ session: { record_list: [{ query: "直接提问" }] } }).title).toBe(
      "直接提问"
    );
    expect(
      extractQuarkMedia({ session: { record_list: [{ request_messages: [{ content: "追问" }] }] } })
        .title
    ).toBe("追问");
    expect(extractQuarkMedia(null)).toEqual({
      title: "",
      author: "",
      avatar: "",
      images: [],
      videos: [],
    });
  });
});

describe("quarkai 解析器", () => {
  it("分享页 __INITIAL_PROPS__ 图集 → 200 image", async () => {
    mockPage(
      pageHtml({
        initialData: JSON.stringify({
          data: {
            title: "AI 生成图片",
            creator: { nick: "夸克用户", avatar: "https://a/u.png" },
            images: [{ url: "https://img.quark.cn/1.png" }, { url: "https://img.quark.cn/2.png" }],
          },
        }),
      })
    );

    const result = await quarkai(SHARE_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img.quark.cn/1.png");
    expect(result.data.images).toHaveLength(2);
    expect(result.data.cover).toBe("https://img.quark.cn/1.png");
    expect(result.data.title).toBe("AI 生成图片");
    expect(result.data.author).toBe("夸克用户");
    expect(result.data.avatar).toBe("https://a/u.png");
    // 页面请求带移动 UA
    const [pageUrl, init] = global.fetch.mock.calls[0];
    expect(pageUrl).toBe(SHARE_URL);
    expect(init.headers["User-Agent"]).toMatch(/iPhone/);
  });

  it("playInfo 视频 → 200 video", async () => {
    mockPage(
      pageHtml({
        initialData: JSON.stringify({
          data: { title: "AI 视频", playInfo: { url: "https://v/out.mp4" } },
        }),
      })
    );

    const result = await quarkai(SHARE_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v/out.mp4");
  });

  it("深度遍历兜底：无直接字段时从嵌套树收集视频与图片", async () => {
    mockPage(
      pageHtml({
        initialData: JSON.stringify({
          data: {
            session: {
              record_list: [
                {
                  response_messages: [
                    { contents: [{ url: "https://img.quark.cn/deep.jpg" }] },
                    { contents: [{ playUrl: "https://v/deep.mp4" }] },
                  ],
                },
              ],
            },
          },
        }),
      })
    );

    const result = await quarkai(SHARE_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v/deep.mp4");
    expect(result.data.images).toEqual(["https://img.quark.cn/deep.jpg"]);
    expect(result.data.title).toBe("夸克 AI 内容");
  });

  it("无 share_id → 400 不请求页面", async () => {
    global.fetch = vi.fn();
    const result = await quarkai("https://act.quark.cn/apps/sharepages/routes/share?biz_id=x");
    expect(result.code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("页面无 __INITIAL_PROPS__ → 404", async () => {
    mockPage("<html><body>error</body></html>");

    const result = await quarkai(SHARE_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("未在夸克分享页中找到内容数据");
  });

  it("数据里无媒体 → 404", async () => {
    mockPage(
      pageHtml({
        initialData: JSON.stringify({ data: { title: "纯文字分享" } }),
      })
    );

    const result = await quarkai(SHARE_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的媒体");
  });

  it("非法输入 → 400", async () => {
    global.fetch = vi.fn();
    expect((await quarkai("not-a-url")).code).toBe(400);
    expect((await quarkai("https://example.com/other")).code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
