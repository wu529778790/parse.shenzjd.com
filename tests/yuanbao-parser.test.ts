import { afterEach, describe, expect, it, vi } from "vitest";
import yuanbao, {
  isYuanbaoUrl,
  extractNextData,
  cleanTitle,
  normalizeUrl,
  pickMultimediaUrl,
  pickMultimediaCover,
  collectMultimedia,
  collectDirectMedia,
  authorFromDict,
  extractAuthor,
  findPrompt,
  parseChatShare,
  parseShareDetail,
} from "@/lib/parsers/yuanbao";

const originalFetch = global.fetch;
const originalEnv = process.env;
afterEach(() => {
  global.fetch = originalFetch;
  process.env = originalEnv;
});

function nextDataHtml(pageProps) {
  const payload = { props: { pageProps } };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    payload
  )}</script></html>`;
}

const MEDIA_VIDEO = {
  type: "video",
  mediaType: "video",
  downloadUrl: "https://cos.tencent.com/v.mp4",
  url: "https://cos.tencent.com/v-fallback.mp4",
  downloadCoverUrl: "https://cos.tencent.com/v-cover.jpg",
};
const MEDIA_IMAGE = {
  mediaType: "image",
  url: "https://cos.tencent.com/i.png",
  resourceUrl: "https://cos.tencent.com/i-fallback.png",
};

const CHAT_PAGE_PROPS = {
  fullChatShareData: {
    chat: {
      shareCardInfo: { title: "[图片]画一只赛博猫", imageFrom: "web", coverUrl: "https://cos/card.png" },
      userInfo: { name: "元宝用户", userId: "u1", imageUrl: "https://cos/u.png" },
      convs: [
        { speaker: "human", displayPrompt: "画一只猫" },
        {
          speaker: "ai",
          speechesV2: [{ extra: { replaces: [{ multimedias: [MEDIA_VIDEO, MEDIA_IMAGE] }] } }],
        },
      ],
    },
  },
};

describe("yuanbao 纯函数", () => {
  it("isYuanbaoUrl 识别 yb.tencent.com / yuanbao.tencent.com", () => {
    expect(isYuanbaoUrl("https://yb.tencent.com/s/abc")).toBe(true);
    expect(isYuanbaoUrl("https://yuanbao.tencent.com/bot/app/share/beautifulPhotos/x")).toBe(true);
    expect(isYuanbaoUrl("https://mail.tencent.com/x")).toBe(false);
    expect(isYuanbaoUrl("bad")).toBe(false);
  });

  it("extractNextData 提取 SSR 数据", () => {
    const payload = extractNextData(nextDataHtml({ a: 1 }));
    expect(payload?.props.pageProps).toEqual({ a: 1 });
    expect(extractNextData("<html></html>")).toBeNull();
    expect(
      extractNextData('<script id="__NEXT_DATA__">{bad}</script>')
    ).toBeNull();
  });

  it("cleanTitle / normalizeUrl", () => {
    expect(cleanTitle("[图片] 画一只猫")).toBe("画一只猫");
    expect(cleanTitle("[视频]开场动画")).toBe("开场动画");
    expect(cleanTitle("A &amp; B")).toBe("A & B");
    expect(cleanTitle(123)).toBe("");
    expect(normalizeUrl("https://a/x?a=1&amp;b=2")).toBe("https://a/x?a=1&b=2");
    expect(normalizeUrl("javascript:alert(1)")).toBe("");
  });

  it("pickMultimediaUrl / pickMultimediaCover 按优先级取值", () => {
    expect(pickMultimediaUrl(MEDIA_VIDEO)).toBe("https://cos.tencent.com/v.mp4");
    expect(pickMultimediaUrl({ resourceUrl: "https://cos/r.mp4" })).toBe("https://cos/r.mp4");
    expect(pickMultimediaUrl({})).toBe("");
    expect(pickMultimediaCover(MEDIA_VIDEO)).toBe("https://cos.tencent.com/v-cover.jpg");
    expect(pickMultimediaCover({ thumbnailUrl: "https://cos/t.jpg" })).toBe("https://cos/t.jpg");
  });

  it("collectMultimedia 按类型归类视频/图片并记封面", () => {
    const acc = { videos: [], images: [], cover: "", title: "", author: null };
    collectMultimedia(MEDIA_VIDEO, acc);
    collectMultimedia(MEDIA_IMAGE, acc);
    collectMultimedia(null, acc);
    expect(acc.videos).toEqual(["https://cos.tencent.com/v.mp4"]);
    expect(acc.images).toEqual(["https://cos.tencent.com/i.png"]);
    expect(acc.cover).toBe("https://cos.tencent.com/v-cover.jpg");
  });

  it("collectDirectMedia 按 key 名归类并跳过 avatar/icon", () => {
    const acc = { videos: [], images: [], cover: "", title: "", author: null };
    collectDirectMedia(
      {
        videoUrl: "https://cos/v.mp4",
        imageUrl: "https://cos/i.png",
        downloadUrl: "https://cos/d.png",
        cover: "https://cos/c.jpg",
        userAvatar: "https://cos/av.png",
        appLogo: "https://cos/logo.png",
        unrelated: "https://cos/skip.txt",
      },
      acc
    );
    expect(acc.videos).toEqual(["https://cos/v.mp4"]);
    expect(acc.images).toEqual(["https://cos/i.png", "https://cos/d.png"]);
    expect(acc.cover).toBe("https://cos/c.jpg");
  });

  it("authorFromDict / extractAuthor / findPrompt", () => {
    expect(authorFromDict({ name: "张三", userId: 7 })).toEqual({
      nickname: "张三",
      authorId: "7",
      avatar: "",
    });
    expect(authorFromDict({})).toBeNull();

    const chat = { userInfo: null };
    const convs = [
      { speaker: "human", role: { nickname: "对话作者" }, userId: 9, displayPrompt: "画一只猫" },
      { speaker: "ai" },
    ];
    expect(extractAuthor(chat, convs)).toEqual({ nickname: "对话作者", authorId: "9", avatar: "" });
    expect(findPrompt(convs)).toBe("画一只猫");
    expect(findPrompt([{ speaker: "ai" }])).toBe("腾讯元宝分享");
  });

  it("parseChatShare 只收 AI 发言并清洗标题", () => {
    const acc = { videos: [], images: [], cover: "", title: "", author: null };
    parseChatShare(CHAT_PAGE_PROPS.fullChatShareData, acc);
    expect(acc.title).toBe("画一只赛博猫");
    expect(acc.author?.nickname).toBe("元宝用户");
    expect(acc.videos).toEqual(["https://cos.tencent.com/v.mp4"]);
    expect(acc.images).toEqual(["https://cos.tencent.com/i.png"]);
    expect(acc.cover).toBe("https://cos.tencent.com/v-cover.jpg");
  });

  it("parseChatShare 图片卡片：无图集时卡片封面补进图集", () => {
    const acc = { videos: [], images: [], cover: "", title: "", author: null };
    parseChatShare(
      {
        chat: {
          shareCardInfo: { title: "t", imageFrom: "web", coverUrl: "https://cos/card.png" },
          convs: [{ speaker: "ai", speechesV2: [] }],
        },
      },
      acc
    );
    expect(acc.images).toEqual(["https://cos/card.png"]);
    expect(acc.cover).toBe("https://cos/card.png");
  });

  it("parseShareDetail 处理 extra JSON 字符串", () => {
    const acc = { videos: [], images: [], cover: "", title: "", author: null };
    parseShareDetail(
      {
        title: "独立分享",
        extra: JSON.stringify({ videoUrl: "https://cos/s.mp4", coverUrl: "https://cos/s.jpg" }),
        userInfo: { nickname: "分享者" },
      },
      acc
    );
    expect(acc.title).toBe("独立分享");
    expect(acc.videos).toEqual(["https://cos/s.mp4"]);
    expect(acc.cover).toBe("https://cos/s.jpg");
    expect(acc.author?.nickname).toBe("分享者");
  });
});

describe("yuanbao 解析器", () => {
  it("对话分享页 SSR → AI 视频直链 + 图片", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response(nextDataHtml(CHAT_PAGE_PROPS), { status: 200 }));

    const result = await yuanbao("https://yb.tencent.com/s/abc123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("画一只赛博猫");
    expect(result.data.author).toBe("元宝用户");
    expect(result.data.avatar).toBe("https://cos/u.png");
    expect(result.data.url).toBe("https://cos.tencent.com/v.mp4");
    expect(result.data.cover).toBe("https://cos.tencent.com/v-cover.jpg");
    expect(result.data.images).toBeUndefined();
    // 默认不带 Cookie
    const init = global.fetch.mock.calls[0][1];
    expect(init.headers.Cookie).toBeUndefined();
  });

  it("纯图集分享 → type image + images 数组", async () => {
    // 只留图片媒体
    const props = JSON.parse(JSON.stringify(CHAT_PAGE_PROPS));
    props.fullChatShareData.chat.convs[1].speechesV2[0].extra.replaces[0].multimedias = [MEDIA_IMAGE];
    global.fetch = vi.fn().mockResolvedValue(new Response(nextDataHtml(props), { status: 200 }));

    const result = await yuanbao("https://yb.tencent.com/s/abc123");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://cos.tencent.com/i.png");
    expect(result.data.images).toEqual(["https://cos.tencent.com/i.png"]);
  });

  it("配置 YUANBAO_COOKIE 时随请求头透传", async () => {
    process.env = { ...originalEnv, YUANBAO_COOKIE: "login_id=abc" };
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response(nextDataHtml(CHAT_PAGE_PROPS), { status: 200 }));

    await yuanbao("https://yb.tencent.com/s/abc123");

    expect(global.fetch.mock.calls[0][1].headers.Cookie).toBe("login_id=abc");
  });

  it("独立视频分享页无 SSR 数据 → 兜底 general_share_detail 接口", async () => {
    const shareUrl = "https://yb.tencent.com/s/bot/app/share/loadingVideo/abc?userId=u9";
    const pageProps = { shareId: "abc" };
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(nextDataHtml(pageProps), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ videoUrl: "https://cos/standalone.mp4" }), { status: 200 })
      );

    const result = await yuanbao(shareUrl);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://cos/standalone.mp4");
    const [apiUrl, apiInit] = global.fetch.mock.calls[1];
    expect(apiUrl).toBe("https://yb.tencent.com/api/share/general_share_detail");
    expect(JSON.parse(apiInit.body)).toEqual({ shareType: "videoWeb", shareId: "abc", userId: "u9" });
    expect(apiInit.headers["x-source"]).toBe("web");
  });

  it("兜底接口返回 error → 404", async () => {
    const shareUrl = "https://yb.tencent.com/s/bot/app/share/loadingVideo/abc";
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(nextDataHtml({ shareId: "abc" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "expired" }), { status: 200 })
      );

    const result = await yuanbao(shareUrl);
    expect(result.code).toBe(404);
  });

  it("普通对话分享页无数据 → 404（不触发独立分享接口）", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response(nextDataHtml({ shareId: "abc" }), { status: 200 }));

    const result = await yuanbao("https://yb.tencent.com/s/abc123");
    expect(result.code).toBe(404);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("HTTP 失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));

    const result = await yuanbao("https://yb.tencent.com/s/abc");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("403");
  });

  it("非腾讯元宝链接直接拒绝", async () => {
    const result = await yuanbao("https://chatgpt.com/share/x");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("腾讯元宝");
  });
});
