import { afterEach, describe, expect, it, vi } from "vitest";
import netease, {
  detectMedia,
  parseLrc,
  rankBrs,
  rankUrlInfos,
  extractNestedVideoUrls,
  extractInitialProps,
  extractEventData,
} from "@/lib/parsers/netease";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("netease 纯函数", () => {
  it("detectMedia 识别 song / mv / mlog / event", () => {
    expect(detectMedia("https://music.163.com/song?id=186016")).toEqual({ type: "song", id: "186016" });
    expect(detectMedia("https://music.163.com/mv?id=10901")).toEqual({ type: "mv", id: "10901" });
    expect(detectMedia("https://fn.music.163.com/landing/mv?appid=1&id=5432")).toEqual({ type: "mv", id: "5432" });
    expect(detectMedia("https://fn.music.163.com/landing/mlog?id=abc")).toEqual({ type: "mlog", id: "abc" });
    expect(detectMedia("https://music.163.com/event?id=1&uid=2")).toEqual({ type: "event", id: "1" });
    expect(detectMedia("https://music.163.com/#/playlist?id=1").type).toBeNull();
  });

  it("parseLrc 与 rankBrs", () => {
    expect(parseLrc("[00:12.34]歌词行\n[01:00]第二行")).toEqual([
      { start: 12.34, text: "歌词行" },
      { start: 60, text: "第二行" },
    ]);
    expect(rankBrs({ 1080: "https://v/1080.mp4", 720: "https://v/720.mp4", 480: "bad" })).toEqual([
      "https://v/1080.mp4",
      "https://v/720.mp4",
    ]);
  });

  it("rankUrlInfos 按 resolution 降序", () => {
    expect(
      rankUrlInfos([
        { url: "https://v/sd.mp4", resolution: 480 },
        { url: "https://v/fhd.mp4", resolution: 1080 },
        { url: "bad", resolution: 720 },
      ])
    ).toEqual(["https://v/fhd.mp4", "https://v/sd.mp4"]);
  });

  it("extractNestedVideoUrls 只收视频后缀地址", () => {
    expect(
      extractNestedVideoUrls({
        a: { videoUrl: "https://v/x.mp4?sign=1", pic: "https://i/a.jpg" },
        b: [{ videoUrl: "https://v/y.mov" }, { extraUrl: "https://v/z.m3u8" }],
      })
    ).toEqual(["https://v/x.mp4?sign=1", "https://v/y.mov", "https://v/z.m3u8"]);
  });

  it("extractInitialProps / extractEventData", () => {
    const props = extractInitialProps(`<script>window.__INITIAL_PROPS__ = {"mlogInfo":{"resource":{}}};</script>`);
    expect(props?.mlogInfo.resource).toEqual({});
    expect(extractInitialProps("<html></html>")).toBeNull();

    const event = extractEventData(
      `<div id="event-data">{&quot;json&quot;:&quot;{}&quot;,&quot;pics&quot;:[]}</div>`
    );
    expect(event).toEqual({ json: "{}", pics: [] });
    expect(extractEventData("<html></html>")).toBeNull();
  });
});

describe("netease 解析器", () => {
  it("歌曲 → 详情 + 播放地址 + 歌词三接口 → 音频直链", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(apiResponse("<html></html>")).mockResolvedValueOnce(
      apiResponse({
        songs: [{ name: "晴天", album: { picUrl: "https://p/cover.jpg" }, artists: [{ name: "周杰伦", id: 6452, img1v1Url: "https://p/a.jpg" }] }],
      })
    ).mockResolvedValueOnce(apiResponse({ data: [{ url: "https://m801.music.126.net/song.mp3" }] })).mockResolvedValueOnce(
      apiResponse({ lrc: { lyric: "[00:01.00]前奏" } })
    );

    const result = await netease("https://music.163.com/song?id=186016");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.name).toBe("晴天");
    expect(result.data.author).toBe("周杰伦");
    expect(result.data.url).toBe("https://m801.music.126.net/song.mp3");
    expect(result.data.lyrics).toBe("[00:01.00]前奏");
    // 第二跳是 song/detail（页面抓取为第一跳）
    expect(global.fetch.mock.calls[1][0]).toContain("/api/song/detail/");
    expect(global.fetch.mock.calls[2][0]).toContain("/api/song/enhance/player/url");
    expect(global.fetch.mock.calls[3][0]).toContain("/api/song/lyric");
  });

  it("MV → brs 多清晰度降序", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(apiResponse("<html></html>")).mockResolvedValueOnce(
      apiResponse({
        data: {
          name: "MV名",
          cover: "https://p/mv.jpg",
          artists: [{ name: "歌手", id: 1, img1v1Url: "https://p/a.jpg" }],
          brs: { 1080: "https://v/1080.mp4", 720: "https://v/720.mp4" },
        },
      })
    );

    const result = await netease("https://music.163.com/mv?id=10901");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v/1080.mp4");
    expect(result.data.videos).toHaveLength(2);
  });

  it("会员歌曲无播放地址 → 404 不给试听片段", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(apiResponse("<html></html>")).mockResolvedValueOnce(
      apiResponse({ songs: [{ name: "付费歌" }] })
    ).mockResolvedValueOnce(apiResponse({ data: [{ url: null }] })).mockResolvedValueOnce(
      apiResponse({ lrc: { lyric: "" } })
    );

    const result = await netease("https://music.163.com/song?id=999");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("会员/付费");
  });

  it("Mlog → __INITIAL_PROPS__ 视频多档", async () => {
    const props = {
      mlogInfo: {
        resource: {
          profile: { nickname: "Mlog作者", avatarUrl: "https://p/u.jpg" },
          content: {
            title: "动态标题",
            video: {
              coverUrl: "https://p/cover.jpg",
              urlInfos: [
                { url: "https://v/low.mp4", resolution: 480 },
                { url: "https://v/high.mp4", resolution: 1080 },
              ],
            },
          },
        },
      },
    };
    const html = `<script>window.__INITIAL_PROPS__ = ${JSON.stringify(props)};</script>`;
    global.fetch = vi.fn().mockResolvedValue(new Response(html, { status: 200 }));

    const result = await netease("https://fn.music.163.com/landing/mlog?id=abc");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("动态标题");
    expect(result.data.author).toBe("Mlog作者");
    expect(result.data.url).toBe("https://v/high.mp4");
  });

  it("非网易云链接直接拒绝", async () => {
    const result = await netease("https://y.qq.com/n/ryqq/songDetail/x");
    expect(result.code).toBe(400);
  });
});
