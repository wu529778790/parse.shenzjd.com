import { afterEach, describe, expect, it, vi } from "vitest";
import lofter, {
  extractInitializeData,
  pickPhotoLinkUrl,
  buildResultFromPostData,
  buildResultFromAnswer,
  getOgFallback,
} from "@/lib/parsers/lofter";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function lofterHtml(initialData, extra = "") {
  return `<html><script>window.__initialize_data__ = ${JSON.stringify(initialData)};</script>${extra}</html>`;
}

function mockPage(html) {
  global.fetch = vi.fn().mockResolvedValue(new Response(html, { status: 200 }));
}

const PHOTO_POST = {
  postData: {
    blogInfo: { blogNickName: "画手乙", bigAvaImg: "https://imglf1.lf127.net/ava.jpg" },
    postView: {
      title: "今日份插画",
      content: "<p>随手画</p>",
      photoPostView: {
        photoLinks: [
          { raw: "https://imglf6.lf127.net/img/raw1.jpg", orign: "https://imglf6.lf127.net/img/o1.jpg" },
          { orign: "https://imglf6.lf127.net/img/o2.jpg" },
          "https://imglf6.lf127.net/img/plain.jpg",
        ],
      },
    },
  },
};

describe("lofter 纯函数", () => {
  it("extractInitializeData 括号配对提取 JSON（容错字符串内花括号）", () => {
    const data = extractInitializeData(
      `<script>window.__initialize_data__ = {"a":"包含}花括号","b":{"c":1}};</script>`
    );
    expect(data).toEqual({ a: "包含}花括号", b: { c: 1 } });
    expect(extractInitializeData("<html></html>")).toBeNull();
  });

  it("pickPhotoLinkUrl 优先 raw，备选 orign，支持纯字符串", () => {
    expect(pickPhotoLinkUrl({ raw: "r.jpg", orign: "o.jpg" })).toBe("r.jpg");
    expect(pickPhotoLinkUrl({ orign: "o.jpg" })).toBe("o.jpg");
    expect(pickPhotoLinkUrl("s.jpg")).toBe("s.jpg");
    expect(pickPhotoLinkUrl(null)).toBe("");
  });

  it("buildResultFromPostData 图文帖 → raw 原图图集", () => {
    const r = buildResultFromPostData(PHOTO_POST);
    expect(r.images).toEqual([
      "https://imglf6.lf127.net/img/raw1.jpg",
      "https://imglf6.lf127.net/img/o2.jpg",
      "https://imglf6.lf127.net/img/plain.jpg",
    ]);
    expect(r.author).toBe("画手乙");
    expect(r.url).toBe("https://imglf6.lf127.net/img/raw1.jpg");
  });

  it("buildResultFromPostData 短视频帖 → originUrl", () => {
    const data = {
      postData: {
        blogInfo: { blogNickName: "up主" },
        postView: {
          title: "视频帖",
          videoPostView: { videoInfo: { originUrl: "https://v.lf127.net/v.mp4", firstFrameUrl: "https://v.lf127.net/f.jpg" } },
        },
      },
    };
    const r = buildResultFromPostData(data);
    expect(r.url).toBe("https://v.lf127.net/v.mp4");
    expect(r.cover).toBe("https://v.lf127.net/f.jpg");
  });

  it("buildResultFromAnswer 标签问答图集", () => {
    const r = buildResultFromAnswer({ answerDetailData: { images: ["https://imglf1.lf127.net/1.jpg"], blogInfo: { blogNickName: "答主" } } });
    expect(r.images).toEqual(["https://imglf1.lf127.net/1.jpg"]);
    expect(r.author).toBe("答主");
    expect(buildResultFromAnswer({ answerDetailData: {} })).toBeNull();
  });

  it("getOgFallback 提取 og 标签", () => {
    const og = getOgFallback('<meta property="og:image" content="https://imglf1.lf127.net/og.jpg">');
    expect(og.cover).toBe("https://imglf1.lf127.net/og.jpg");
  });
});

describe("lofter 解析器", () => {
  it("图文帖 → 无损图集", async () => {
    mockPage(lofterHtml(PHOTO_POST));
    const result = await lofter("https://emm3716958.lofter.com/post/74daebd2_34ec49f1a");
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("今日份插画");
    expect(result.data.author).toBe("画手乙");
    expect(result.data.images).toHaveLength(3);
    expect(result.data.cover).toBe("https://imglf6.lf127.net/img/raw1.jpg");
  });

  it("initialData 缺失时 OG 兜底", async () => {
    mockPage('<html><meta property="og:title" content="兜底"><meta property="og:image" content="https://imglf1.lf127.net/og.jpg"></html>');
    const result = await lofter("https://xxx.lofter.com/post/abc");
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("兜底");
    expect(result.data.url).toBe("https://imglf1.lf127.net/og.jpg");
  });

  it("无媒体 → 404", async () => {
    mockPage("<html>空</html>");
    const result = await lofter("https://xxx.lofter.com/post/abc");
    expect(result.code).toBe(404);
  });

  it("非 lofter 链接直接拒绝", async () => {
    const result = await lofter("https://example.com/post/abc");
    expect(result.code).toBe(400);
  });
});
