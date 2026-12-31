import { createCipheriv, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import doubao, {
  decipherFplayUrl,
  detectRoute,
  deriveFplayKey,
  expandJsonStrings,
  extractCreationMedia,
  extractScriptPayloads,
  extractThreadText,
  findCreations,
  findFirstString,
  sanitizeVideoUrl,
} from "@/lib/parsers/doubao";

const originalFetch = global.fetch;
const originalCookie = process.env.DOUBAO_COOKIE;
afterEach(() => {
  global.fetch = originalFetch;
  if (originalCookie === undefined) delete process.env.DOUBAO_COOKIE;
  else process.env.DOUBAO_COOKIE = originalCookie;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function redirectResponse(finalUrl) {
  const res = new Response(null, { status: 302 });
  Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

const VIDEO_URL =
  "https://www.doubao.com/video-sharing?share_id=41356597786354690&video_id=v0d69cg10004d6978e2ljht0i4fdpp00";

// 与生产同构的分享接口返回：play_info 带水印预览 + user_info + prompt
const SHARE_DATA = {
  code: 0,
  data: {
    prompt: "一只赛博朋克风格的猫",
    play_info: { main: "https://v.doubaocdn.com/wm.mp4?lr=exp", poster_url: "https://p/wm.jpg" },
    user_info: { nickname: "豆包用户", avatar: "https://p/a.jpg" },
  },
};

describe("doubao 纯函数", () => {
  it("detectRoute 识别 video-sharing / music-sharing / thread / chat / 短链", () => {
    expect(detectRoute(VIDEO_URL)).toEqual({
      type: "video",
      shareId: "41356597786354690",
      videoId: "v0d69cg10004d6978e2ljht0i4fdpp00",
    });
    expect(
      detectRoute("https://www.doubao.com/music-sharing?vid=v02292g10006&share_id=5")
    ).toEqual({ type: "music", vid: "v02292g10006" });
    expect(detectRoute("https://www.doubao.com/thread/w8293749281").type).toBe("thread");
    expect(detectRoute("https://www.doubao.com/chat/38441154953364226").type).toBe("thread");
    expect(detectRoute("https://aka.doubaocdn.com/s/1YhxpyXRVS").type).toBe("short");
    expect(detectRoute("https://www.doubao.com/home").type).toBeNull();
    expect(detectRoute("https://example.com/video-sharing?share_id=1&video_id=2").type).toBeNull();
    expect(detectRoute("not a url").type).toBeNull();
  });

  it("decipherFplayUrl 可解密 FPLAY 加密流（密钥派生 + AES-128-CBC）", () => {
    // 与生产同构：key_seed 为 base64url 的 32 字节种子
    const keySeed = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
    const plainUrl = "https://v.doubaocdn.com/1080p.mp4?sign=x";
    const { key, iv } = deriveFplayKey(keySeed);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(plainUrl, "utf8")),
      cipher.final(),
    ]);
    // 密文结构：4 字节丢弃头 + AES 密文，整体 base64url
    const encrypted = Buffer.concat([randomBytes(4), ciphertext]).toString("base64url");

    expect(decipherFplayUrl(encrypted, keySeed)).toBe(plainUrl);
    expect(decipherFplayUrl("", keySeed)).toBe("");
    expect(decipherFplayUrl(encrypted, "")).toBe("");
    expect(decipherFplayUrl("not-base64!!", keySeed)).toBe("");
  });

  it("sanitizeVideoUrl 移除 lr 参数并把 cd 水印位归零", () => {
    expect(sanitizeVideoUrl("https://v/a.mp4?lr=exp")).toBe("https://v/a.mp4");
    expect(sanitizeVideoUrl("https://v/a.mp4?br=1&lr=exp")).toBe("https://v/a.mp4?br=1");
    expect(sanitizeVideoUrl("https://v/a.mp4?cd=0%7C0%7C1%7C3")).toBe(
      "https://v/a.mp4?cd=0%7C0%7C0%7C3"
    );
    expect(sanitizeVideoUrl("")).toBe("");
  });

  it("extractScriptPayloads 提取 data-fn-args（含 HTML 实体转义与 router 载荷）", () => {
    const payload = { title: "豆包对话", sections: [] };
    const escaped = JSON.stringify(payload).replace(/"/g, "&quot;");
    const html =
      `<script data-fn-name="r" data-fn-args="${escaped}" nonce="abc"></script>` +
      `<script data-fn-args="{broken"></script>`;
    const roots = extractScriptPayloads(html);
    expect(roots).toHaveLength(1);
    expect(roots[0].title).toBe("豆包对话");
    expect(extractScriptPayloads("<html></html>")).toEqual([]);
    expect(extractScriptPayloads("")).toEqual([]);
  });

  it("expandJsonStrings 展开嵌套 JSON 字符串", () => {
    const inner = { message_type: "answer", content: "回答文本" };
    const nested = { block: JSON.stringify(inner) };
    const expanded = expandJsonStrings(nested);
    expect(expanded.block).toEqual(inner);
    expect(expandJsonStrings("普通文本")).toBe("普通文本");
    expect(expandJsonStrings({ block: "{broken" }).block).toBe("{broken");
  });

  it("findCreations / extractCreationMedia 收集实体中的原图与视频 vid", () => {
    const roots = [
      {
        router: {
          creation: {
            image: {
              image_ori: "https://i/ori.jpg",
              image_ori_raw: "https://i/raw.jpg",
            },
          },
          extra: [{ creation: { video: { vid: "v0d69cg", poster_url: "https://p/poster.jpg" } } }],
        },
      },
    ];
    const creations = findCreations(roots);
    expect(creations).toHaveLength(2);
    const media = extractCreationMedia(creations);
    expect(media.images).toEqual(["https://i/raw.jpg"]);
    expect(media.vids).toEqual(["v0d69cg"]);
    expect(media.posters).toEqual(["https://p/poster.jpg"]);
    expect(findCreations("text")).toEqual([]);
    expect(extractCreationMedia([])).toEqual({ images: [], vids: [], posters: [] });
  });

  it("findFirstString / extractThreadText 提取标题与对话正文", () => {
    const roots = [
      {
        title: "豆包对话标题",
        messages: [
          { message_type: "user", content: "帮我画只猫" },
          { message_type: "answer", content: "好的，这是图片" },
        ],
      },
    ];
    expect(findFirstString(roots, "title")).toBe("豆包对话标题");
    expect(findFirstString(roots, "not-exist")).toBe("");
    expect(findFirstString(null, "title")).toBe("");
    expect(extractThreadText(roots)).toEqual(["帮我画只猫", "好的，这是图片"]);
    // JSON 形态的 content 不当正文
    expect(extractThreadText([{ content: '{"a":1}' }])).toEqual([]);
    expect(extractThreadText("text")).toEqual([]);
  });
});

describe("doubao 解析器", () => {
  it("video-sharing 未配置 Cookie → get_video_model 失败 → 分享接口降级（带水印预览）", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 0, data: { results: [] } }))
      .mockResolvedValueOnce(apiResponse(SHARE_DATA));

    const result = await doubao(VIDEO_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("一只赛博朋克风格的猫");
    expect(result.data.author).toBe("豆包用户");
    expect(result.data.avatar).toBe("https://p/a.jpg");
    expect(result.data.cover).toBe("https://p/wm.jpg");
    // lr 参数清洗
    expect(result.data.url).toBe("https://v.doubaocdn.com/wm.mp4");
    // 未配置 Cookie：请求头不带 Cookie
    expect(global.fetch.mock.calls[0][1].headers.Cookie).toBeUndefined();
  });

  it("video-sharing 配置 DOUBAO_COOKIE → get_play_info 原画无水印直链", async () => {
    process.env.DOUBAO_COOKIE = "sessionid_ss=test-session";
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 401, msg: "login invalid" }))
      .mockResolvedValueOnce(
        apiResponse({
          code: 0,
          data: {
            original_media_info: { main_url: "https://v.doubaocdn.com/hd.mp4?lr=exp" },
            poster_url: "https://p/hd.jpg",
          },
        })
      )
      .mockResolvedValueOnce(apiResponse(SHARE_DATA));

    const result = await doubao(VIDEO_URL);

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://v.doubaocdn.com/hd.mp4");
    expect(result.data.cover).toBe("https://p/hd.jpg");
    // 鉴权接口请求必须带 Cookie
    expect(global.fetch.mock.calls[0][1].headers.Cookie).toContain("sessionid_ss=test-session");
    expect(global.fetch.mock.calls[1][0]).toContain("samantha/media/get_play_info");
  });

  it("video-sharing 缺少 video_id → 400", async () => {
    const result = await doubao("https://www.doubao.com/video-sharing?share_id=1");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("video_id");
    expect(global.fetch).toBe(originalFetch);
  });

  it("video-sharing 全部接口被风控且未配置 Cookie → 403", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 401 }))
      .mockResolvedValueOnce(apiResponse({ code: 1000, msg: "login invalid" }));

    const result = await doubao(VIDEO_URL);
    expect(result.code).toBe(403);
    expect(result.msg).toContain("DOUBAO_COOKIE");
  });

  it("video-sharing 配置 Cookie 但内容已删除 → 404", async () => {
    process.env.DOUBAO_COOKIE = "sessionid_ss=test-session";
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 401 }))
      .mockResolvedValueOnce(apiResponse({ code: 401 }))
      .mockResolvedValueOnce(apiResponse({ code: 1000, msg: "content deleted" }));

    const result = await doubao(VIDEO_URL);
    expect(result.code).toBe(404);
    expect(result.msg).toContain("不存在或已删除");
  });

  it("music-sharing 配置 Cookie → get_play_info media_type=audio → type=music", async () => {
    process.env.DOUBAO_COOKIE = "sessionid_ss=test-session";
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ code: 401 }))
      .mockResolvedValueOnce(
        apiResponse({
          code: 0,
          data: {
            original_media_info: { main_url: "https://a.doubaocdn.com/song.mp3" },
            media_type: "audio",
          },
        })
      );

    const result = await doubao(
      "https://www.doubao.com/music-sharing?vid=v02292g10006dadu4kq7dld48hgk0dn0&share_id=5"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.url).toBe("https://a.doubaocdn.com/song.mp3");
    expect(result.data.audioUrl).toBe("https://a.doubaocdn.com/song.mp3");
  });

  it("music-sharing 缺少 vid → 400", async () => {
    const result = await doubao("https://www.doubao.com/music-sharing?share_id=5");
    expect(result.code).toBe(400);
    expect(global.fetch).toBe(originalFetch);
  });

  it("thread 对话分享 → data-fn-args 负载 → 无水印原图输出", async () => {
    const payload = {
      title: "豆包对话标题",
      sections: [
        {
          creation: {
            image: { image_ori_raw: "https://i/raw.jpg", image_ori: "https://i/ori.jpg" },
          },
        },
        { messages: [{ message_type: "user", content: "帮我画只猫" }] },
      ],
    };
    const escaped = JSON.stringify(payload).replace(/"/g, "&quot;");
    const html = `<html><body><script data-fn-name="r" data-fn-args="${escaped}" nonce="a"></script></body></html>`;
    global.fetch = vi.fn().mockResolvedValueOnce(new Response(html, { status: 200 }));

    const result = await doubao("https://www.doubao.com/thread/w8293749281");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("豆包对话标题");
    expect(result.data.desc).toBe("帮我画只猫");
    expect(result.data.url).toBe("https://i/raw.jpg");
    expect(result.data.images).toEqual(["https://i/raw.jpg"]);
  });

  it("aka 短链 302 → CDN 直链 mp4 直接返回", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://v.doubaocdn.com/direct.mp4"));

    const result = await doubao("https://aka.doubaocdn.com/s/1YhxpyXRVS");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v.doubaocdn.com/direct.mp4");
  });

  it("非豆包链接直接拒绝 → 400", async () => {
    const result = await doubao("https://example.com/video-sharing?share_id=1&video_id=2");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("豆包");
    expect(global.fetch).toBe(originalFetch);
  });

  it("无法识别的豆包页面路径 → 400", async () => {
    const result = await doubao("https://www.doubao.com/home");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("无法识别");
  });

  it("thread 页面无脚本负载 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html><body>404</body></html>", { status: 200 }));

    const result = await doubao("https://www.doubao.com/thread/w8293749281");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的媒体");
  });
});
