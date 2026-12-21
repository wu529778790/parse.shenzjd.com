// @ts-nocheck
/**
 * 2026-12 线上日志修复回归测试：
 * - 微博：支持 weibo.com/{uid}/{bid}（如 R6jDqs3Wt）与用户主页/直播间友好提示；
 * - Twitter：cdn.syndication.twimg.com 返回 403 时自动降级 api.vxtwitter.com；
 * - 新片场：识别 HTTP 200 + x-tt-system-error / _waf_captcha_token 反爬页，超时返回 504；
 * - 小红书：识别缺少 noteId 的 /explore?secondshare=...，超时返回 504；
 * - 美拍：识别「请打开美拍APP查看」提示；
 * - /api/parse：verify 判 404 置空唯一视频直链时返回 201 而非缓存空壳 200。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import weibo from "@/lib/parsers/weibo";
import twitter from "@/lib/parsers/twitter";
import xinpianchang from "@/lib/parsers/xinpianchang";
import xhs from "@/lib/parsers/xhs";
import meipai from "@/lib/parsers/meipai";
import { GET as parseGet } from "@/app/api/parse/route.js";
import { _resetForTests } from "@/lib/result-cache";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
  _resetForTests();
});

describe("weibo 解析器：bid 短码与主页/直播提示", () => {
  it("用户主页 weibo.com/u/<uid> 立即返回 400 友好提示，不发上游请求", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;

    const res = await weibo("https://weibo.com/u/6739933108");
    expect(res.code).toBe(400);
    expect(res.msg).toContain("用户主页");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("直播间地址 wblive-out.api.weibo.com 立即返回 400 友好提示", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;

    const res = await weibo(
      "https://wblive-out.api.weibo.com/2/wblive/room/play?id=1022:123"
    );
    expect(res.code).toBe(400);
    expect(res.msg).toContain("直播间");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("支持 weibo.com/{uid}/{bid}（如 R6jDqs3Wt），通过 m.weibo.cn 拿到视频直链", async () => {
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("genvisitor")) {
        return new Response('{"data":{"tid":"t1"}}', { status: 200 });
      }
      if (u.includes("incarnate")) {
        return new Response('{"data":{"sub":"s1","subp":"sp1"}}', { status: 200 });
      }
      if (u.includes("m.weibo.cn/statuses/show?id=R6jDqs3Wt")) {
        return new Response(
          JSON.stringify({
            ok: 1,
            data: {
              text: "央视军事视频",
              user: { screen_name: "央视军事" },
              page_info: {
                object_id: "1034:5314893717635182",
                media_info: {
                  stream_url_hd: "https://f.video.weibocdn.com/hd.mp4",
                },
                urls: {
                  mp4_720p_mp4: "https://f.video.weibocdn.com/720p.mp4",
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes("tv/api/component")) {
        return new Response(
          JSON.stringify({
            data: {
              Component_Play_Playinfo: {
                title: "央视军事视频",
                urls: { "高清 1080P": "https://f.video.weibocdn.com/1080p.mp4" },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const res = await weibo("https://weibo.com/6189120710/R6jDqs3Wt");
    expect(res.code).toBe(200);
    expect(res.data.type).toBe("video");
    expect(res.data.url).toBe("https://f.video.weibocdn.com/1080p.mp4");
  });
});

describe("twitter 解析器：syndication 403 自动降级 vxtwitter", () => {
  it("syndication 返回 403 时降级 api.vxtwitter.com/i/status/{id} 成功提取视频", async () => {
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("cdn.syndication.twimg.com")) {
        return new Response('{"error":"Forbidden."}', { status: 403 });
      }
      if (u.includes("api.vxtwitter.com/i/status/1998917275349557655")) {
        return new Response(
          JSON.stringify({
            text: "hello video",
            user_name: "Tester",
            user_screen_name: "tester",
            user_profile_image_url: "https://pbs.twimg.com/avatar.jpg",
            media_extended: [
              {
                type: "video",
                url: "https://video.twimg.com/ext_tw_video/720p.mp4",
                thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const res = await twitter(
      "https://x.com/heibaiyou_/status/1998917275349557655/video/1"
    );
    expect(res.code).toBe(200);
    expect(res.data.type).toBe("video");
    expect(res.data.url).toBe("https://video.twimg.com/ext_tw_video/720p.mp4");
    expect(res.data.author).toBe("Tester");
  });
});

describe("新片场 / 小红书 / 美拍 / parse verify 404 边界处理", () => {
  it("新片场 HTTP 200 + x-tt-system-error WAF 挑战页识别为反爬拦截", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("<html>captcha verify waf _waf_captcha_token</html>", {
        status: 200,
        headers: { "x-tt-system-error": "3" },
      })
    );

    const res = await xinpianchang("https://www.xinpianchang.com/a13161198");
    expect(res.code).toBe(400);
    expect(res.msg).toContain("反爬拦截");
  });

  it("新片场网络超时返回 504 而非 500", async () => {
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    global.fetch = vi.fn().mockRejectedValue(err);

    const res = await xinpianchang("https://www.xinpianchang.com/a13161198");
    expect(res.code).toBe(504);
    expect(res.msg).toContain("超时");
  });

  it("小红书缺少 noteId 的 /explore?secondshare=... 返回明确 400 提示", async () => {
    const target =
      "https://www.xiaohongshu.com/explore?secondshare=weixin&share_id=abc";
    global.fetch = vi.fn().mockImplementation(async (u) => {
      const r = new Response(
        "<html><script>window.__INITIAL_STATE__={\"note\":{}}</script></html>",
        { status: 200 }
      );
      Object.defineProperty(r, "url", { value: String(u) });
      return r;
    });

    const res = await xhs(target);
    expect(res.code).toBe(400);
    expect(res.msg).toContain("缺少笔记 ID");
  });

  it("美拍页面提示「请打开美拍APP查看」时返回明确 400 提示", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("<html><body><p>请打开美拍APP查看~</p></body></html>", {
        status: 200,
      })
    );

    const res = await meipai("http://www.meipai.com/media/625501111");
    expect(res.code).toBe(400);
    expect(res.msg).toContain("美拍 App");
  });

  it("/api/parse 直链经 verify 判 404 且无图集/多P时返回 code=201 而非空壳 200", async () => {
    const shareUrl = "https://www.douyin.com/video/7719345208340532522";
    const routerData = {
      loaderData: {
        "video_(id)/page": {
          videoInfoRes: {
            item_list: [
              {
                author: { nickname: "作者" },
                desc: "测试",
                aweme_type: 0,
                video: {
                  duration: 10000,
                  play_addr: {
                    url_list: ["https://aweme.snssdk.com/aweme/v1/playwm/?video_id=dead"],
                  },
                },
              },
            ],
          },
        },
      },
    };

    global.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u === shareUrl) {
        const r = new Response("ok", { status: 200 });
        Object.defineProperty(r, "url", { value: u });
        return r;
      }
      if (u.includes("iesdouyin.com/share/video/7719345208340532522")) {
        return new Response(
          `<script>window._ROUTER_DATA = ${JSON.stringify(routerData)}</script>`,
          { status: 200 }
        );
      }
      // verifyDirectUrl HEAD & GET Range 均返回 404
      if (u.includes("aweme.snssdk.com")) {
        expect(init?.headers?.Referer).toBe("https://www.douyin.com/");
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });

    const res = await parseGet(
      new Request(`http://127.0.0.1/api/parse?url=${encodeURIComponent(shareUrl)}`, {
        headers: { "x-forwarded-for": "203.0.113.44" },
      })
    );
    const json = await res.json();
    expect(json.code).toBe(201);
    expect(json.data?.url).toBeUndefined();
  });
});
