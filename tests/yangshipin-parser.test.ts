import { afterEach, describe, expect, it, vi } from "vitest";
import yangshipin, {
  generateCkey,
  extractStateJson,
  extractMetaRefresh,
  extractVideoMetaFromStates,
  parsePlayvinfo,
} from "@/lib/parsers/yangshipin";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function jsonpText(body) {
  return `callback(${JSON.stringify(body)})`;
}

describe("yangshipin 纯函数", () => {
  it("generateCkey 前缀 --01、大写 hex、同输入稳定、不同 rnd 不同", () => {
    const a = generateCkey("l00005817wl", "1767100000", "abcdefabcdefabcdefabcdefabcdefab");
    const b = generateCkey("l00005817wl", "1767100000", "abcdefabcdefabcdefabcdefabcdefab");
    const c = generateCkey("l00005817wl", "1767100001", "abcdefabcdefabcdefabcdefabcdefab");
    expect(a.startsWith("--01")).toBe(true);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    // AES-128-CBC 输出必为 16 字节倍数 → hex 长度 32 的倍数
    expect((a.length - 4) % 32).toBe(0);
    expect(a.slice(4)).toMatch(/^[0-9A-F]+$/);
  });

  it("extractStateJson 括号配对提取（容错字符串内花括号）", () => {
    const html = `<script>window.__STATE_video__ = {"payloads":{"sharevideo":{"vid":"v001","title":"含}引号"}}};</script>`;
    const state = extractStateJson(html, "__STATE_video__");
    expect(state.payloads.sharevideo.vid).toBe("v001");
    expect(extractStateJson(html, "__STATE_none__")).toBeNull();
  });

  it("extractMetaRefresh 提取 meta refresh 跳转地址", () => {
    expect(
      extractMetaRefresh(`<meta http-equiv="refresh" content="0;url=https://m.yangshipin.cn/video?vid=v001">`)
    ).toBe("https://m.yangshipin.cn/video?vid=v001");
    expect(extractMetaRefresh("<html></html>")).toBe("");
  });

  it("extractVideoMetaFromStates 横屏 sharevideo / 竖屏 videoData", () => {
    const landscape = `<script>window.__STATE_video__ = ${JSON.stringify({
      payloads: { sharevideo: { vid: "v001", title: "新闻视频", cover_pic: "https://c.jpg", om_info: { title: "央视频道" } } },
    })};</script>`;
    expect(extractVideoMetaFromStates(landscape)).toEqual({
      vid: "v001",
      title: "新闻视频",
      cover: "https://c.jpg",
      author: "央视频道",
      avatar: "",
    });

    const portrait = `<script>window.__STATE_portrait_video__ = ${JSON.stringify({
      payloads: {
        videoDataList: {
          items: [{ videoData: { vid: "l001", title: "微短剧", shareItem: { shareImgUrl: "https://s.jpg" }, detailFollowItem: { actorItem: { nickname: "演员甲", avatar: "https://a.jpg" } } } }],
        },
      },
    })};</script>`;
    expect(extractVideoMetaFromStates(portrait)).toEqual({
      vid: "l001",
      title: "微短剧",
      cover: "https://s.jpg",
      author: "演员甲",
      avatar: "https://a.jpg",
    });

    expect(extractVideoMetaFromStates("<html></html>")).toBeNull();
  });

  it("parsePlayvinfo 解析 JSONP 包裹的 vl.vi 并拼接直链", () => {
    const text = jsonpText({
      vl: {
        vi: [
          {
            ul: { ui: [{ url: "https://mp4.yangshipin.cn/" }] },
            fn: "v001.mp4",
            fvkey: "vk123",
            ti: "节目标题",
          },
        ],
      },
    });
    const parsed = parsePlayvinfo(text);
    expect(parsed.url).toBe("https://mp4.yangshipin.cn/v001.mp4?vkey=vk123&platform=2");
    expect(parsed.title).toBe("节目标题");
  });
});

describe("yangshipin 解析器", () => {
  it("短链 meta refresh → vid → playvinfo 探针 + cKey 签名请求 → MP4", async () => {
    const shortHtml = `<meta http-equiv="refresh" content="0;url=https://m.yangshipin.cn/portrait_video?vid=l00005817wl">`;
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(shortHtml, { status: 200 })) // 短链页
      .mockResolvedValueOnce(new Response(jsonpText({ curTime: 1767100000 }), { status: 200 })) // 探针
      .mockResolvedValueOnce(
        new Response(
          jsonpText({ vl: { vi: [{ ul: { ui: [{ url: "https://mp4.yangshipin.cn/" }] }, fn: "l001.mp4", fvkey: "vk", ti: "微短剧第一集" }] } }),
          { status: 200 }
        )
      );

    const result = await yangshipin("https://www.yspapp.cn/5Sqx");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("微短剧第一集");
    expect(result.data.vid).toBe("l00005817wl");
    expect(result.data.url).toBe("https://mp4.yangshipin.cn/l001.mp4?vkey=vk&platform=2");
    // cKey 签名请求带 encryptVer=8.1 与探针时间戳
    const signedUrl = new URL(global.fetch.mock.calls[2][0]);
    expect(signedUrl.searchParams.get("encryptVer")).toBe("8.1");
    expect(signedUrl.searchParams.get("_rnd")).toBe("1767100000");
    expect(signedUrl.searchParams.get("cKey")).toMatch(/^--01/);
  });

  it("图文资讯 → 开放接口（固定 vappid/vsecret）→ 图集 + 音频", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          errCode: 0,
          head: { title: "央视频资讯", source: "央视新闻", coverImage: "https://c.jpg" },
          content: {
            images: ["https://i1.jpg", "https://i2.jpg"],
            content: "<p>第一段</p><p>第二段</p>",
          },
          audioCapsule: { audioUrl: "https://audio.mp3" },
        },
      })
    );

    const result = await yangshipin(
      "https://m.yangshipin.cn/static/article.html?articleid=e05kmjv3gty29"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("央视频资讯");
    expect(result.data.author).toBe("央视新闻");
    expect(result.data.images).toEqual(["https://i1.jpg", "https://i2.jpg"]);
    expect(result.data.audioUrl).toBe("https://audio.mp3");
    expect(result.data.desc).toBe("第一段\n\n第二段");
    expect(global.fetch.mock.calls[0][0]).toContain("vappid=59306155");
  });

  it("articleId 接口首个域名失败时走备用域名", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad", { status: 500 }))
      .mockResolvedValueOnce(
        jsonResponse({ data: { errCode: 0, head: { title: "备用域名" }, content: { images: ["https://i.jpg"] } } })
      );

    const result = await yangshipin(
      "https://m.yangshipin.cn/static/article.html?articleid=abc"
    );
    expect(result.code).toBe(200);
    expect(result.data.title).toBe("备用域名");
  });

  it("query 直带 vid 的链接直接走播放接口", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(jsonpText({ curTime: 123 }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          jsonpText({ vl: { vi: [{ ul: { ui: [{ url: "https://mp4.cn/" }] }, fn: "v.mp4", fvkey: "k" }] } }),
          { status: 200 }
        )
      );

    const result = await yangshipin("https://m.yangshipin.cn/video?type=0&vid=v000007pgfu");
    expect(result.code).toBe(200);
    expect(result.data.url).toContain("v.mp4");
  });

  it("非央视频链接直接拒绝", async () => {
    const result = await yangshipin("https://example.com/portrait_video?vid=x");
    expect(result.code).toBe(400);
  });
});
