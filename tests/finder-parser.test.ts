import { afterEach, describe, expect, it, vi } from "vitest";
import finder, {
  extractShortUri,
  extractAuthFromPlayableUrl,
  buildResultFromFeedInfo,
} from "@/lib/parsers/finder";

const originalFetch = global.fetch;
const originalEnv = process.env.YUANBAO_COOKIE;
afterEach(() => {
  global.fetch = originalFetch;
  if (originalEnv === undefined) delete process.env.YUANBAO_COOKIE;
  else process.env.YUANBAO_COOKIE = originalEnv;
});

const FULL_FEED_INFO = {
  mediaType: 4,
  title: "视频号视频标题",
  coverUrl: "https://finder.video.qq.com/cover.jpg",
  author: { nickname: "视频号作者", headImgUrl: "https://wx.qlogo.cn/h.jpg" },
  videoUrl: "",
  h264VideoInfo: { videoUrl: "https://finder.video.qq.com/h264.mp4" },
  h265VideoInfo: { videoUrl: "https://finder.video.qq.com/h265.mp4" },
};

const ALBUM_FEED_INFO = {
  mediaType: 2,
  title: "视频号图集",
  author: { nickname: "图集作者" },
  picInfo: [{ url: "https://finder.video.qq.com/1.jpg" }, { url: "https://finder.video.qq.com/2.jpg" }],
  bgmInfo: { bgmUrl: "https://wx.music.tc.qq.com/C400xxx.m4a" },
};

function mockFetchSequence(responses) {
  global.fetch = vi.fn();
  for (const r of responses) global.fetch.mockResolvedValueOnce(r);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("finder 纯函数", () => {
  it("extractShortUri 支持短链与预览页 id", () => {
    expect(extractShortUri("https://weixin.qq.com/sph/AzGrUgqzFv")).toBe("AzGrUgqzFv");
    expect(
      extractShortUri("https://channels.weixin.qq.com/finder-preview/pages/sph?id=APclmPJEZ0")
    ).toBe("APclmPJEZ0");
    expect(extractShortUri("https://example.com/sph/abc")).toBe("");
    expect(extractShortUri("not-a-url")).toBe("");
  });

  it("extractAuthFromPlayableUrl 提取 token + export_id", () => {
    const auth = extractAuthFromPlayableUrl({
      data: {
        playable_url:
          "https://channels.weixin.qq.com/finder-preview/pages/sph?id=xxx&token=tok123&export_id=eid456",
      },
    });
    expect(auth).toEqual({ token: "tok123", exportId: "eid456" });
    expect(extractAuthFromPlayableUrl({ data: {} })).toBeNull();
    expect(extractAuthFromPlayableUrl(null)).toBeNull();
  });

  it("buildResultFromFeedInfo 视频优先 h264/h265 备选", () => {
    const r = buildResultFromFeedInfo(FULL_FEED_INFO);
    expect(r.videoUrl).toBe("https://finder.video.qq.com/h264.mp4");
    expect(r.mediaType).toBe(4);
    expect(r.author).toBe("视频号作者");
  });

  it("buildResultFromFeedInfo 图集 picInfo + bgm", () => {
    const r = buildResultFromFeedInfo(ALBUM_FEED_INFO);
    expect(r.images).toEqual([
      "https://finder.video.qq.com/1.jpg",
      "https://finder.video.qq.com/2.jpg",
    ]);
    expect(r.audioUrl).toBe("https://wx.music.tc.qq.com/C400xxx.m4a");
    expect(r.videoUrl).toBe("");
    expect(r.cover).toBe("https://finder.video.qq.com/1.jpg");
  });
});

describe("finder 解析器", () => {
  it("配置 YUANBAO_COOKIE → 元宝换凭证 → 完整视频解析", async () => {
    process.env.YUANBAO_COOKIE = "hy_user=u; hy_token=t";
    mockFetchSequence([
      jsonResponse({ data: { playable_url: "https://channels.weixin.qq.com/x?token=tok123&export_id=eid456" } }),
      jsonResponse({ data: { feedInfo: FULL_FEED_INFO } }),
    ]);

    const result = await finder("https://weixin.qq.com/sph/AzGrUgqzFv");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("视频号视频标题");
    expect(result.data.author).toBe("视频号作者");
    expect(result.data.url).toBe("https://finder.video.qq.com/h264.mp4");
    // 第 2 跳是 get_feed_info，授权模式带 exportId 与 generalToken
    const feedBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(feedBody.exportId).toBe("eid456");
    expect(feedBody.baseReq.generalToken).toBe("tok123");
  });

  it("未配置 Cookie → 匿名兜底只有作者封面 → 403 提示", async () => {
    mockFetchSequence([
      jsonResponse({
        data: {
          feedInfo: {
            mediaType: 4,
            nickname: "匿名作者",
            coverUrl: "https://finder.video.qq.com/cover.jpg",
          },
        },
      }),
    ]);

    const result = await finder("https://weixin.qq.com/sph/AzGrUgqzFv");

    expect(result.code).toBe(403);
    expect(result.msg).toContain("YUANBAO_COOKIE");
  });

  it("图集内容完整解析（元宝通道）", async () => {
    process.env.YUANBAO_COOKIE = "hy_user=u; hy_token=t";
    mockFetchSequence([
      jsonResponse({ data: { playable_url: "https://x?token=t&export_id=e" } }),
      jsonResponse({ data: { feedInfo: ALBUM_FEED_INFO } }),
    ]);

    const result = await finder("https://weixin.qq.com/sph/APclmPJEZ0");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.images).toHaveLength(2);
    expect(result.data.audioUrl).toContain(".m4a");
  });

  it("非视频号链接直接拒绝", async () => {
    const result = await finder("https://example.com/sph/abc");
    expect(result.code).toBe(400);
  });
});
