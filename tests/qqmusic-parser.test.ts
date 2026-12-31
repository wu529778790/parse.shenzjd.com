import { afterEach, describe, expect, it, vi } from "vitest";
import qqmusic, {
  detectMedia,
  extractSsrFirstPageData,
  parseLrc,
  applySongMetadata,
  extractMvStreams,
} from "@/lib/parsers/qqmusic";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe("qqmusic 纯函数", () => {
  it("detectMedia 识别 MV / 歌曲 / playsong", () => {
    expect(detectMedia("https://y.qq.com/n/ryqq/mv/abc123")).toEqual({
      type: "mv", vid: "abc123", songmid: "", songid: "",
    });
    expect(
      detectMedia("https://i.y.qq.com/v8/playsong.html?songmid=0039MnYb0qxYhV")
    ).toEqual({ type: "song", vid: "", songmid: "0039MnYb0qxYhV", songid: "" });
    expect(
      detectMedia("https://y.qq.com/n/ryqq/songDetail/004Z8Ihr0JIu5s")
    ).toEqual({ type: "song", vid: "", songmid: "004Z8Ihr0JIu5s", songid: "" });
    expect(
      detectMedia("https://i.y.qq.com/v8/playsong.html?songid=123456")
    ).toEqual({ type: "song", vid: "", songmid: "", songid: "123456" });
  });

  it("extractSsrFirstPageData 双层 JSON 解码", () => {
    const inner = JSON.stringify({ data: { song: { mid: "m1" } } });
    const html = `window.__ssrFirstPageData__ = ${JSON.stringify(inner)};`;
    expect(extractSsrFirstPageData(html)?.data.song.mid).toBe("m1");
    expect(extractSsrFirstPageData("<html></html>")).toBeNull();
  });

  it("parseLrc 转时间轴并丢弃空行", () => {
    const lrc = "[00:01.50]第一句\n[00:05]第二句\n[00:10] \n[ti:歌名]";
    expect(parseLrc(lrc)).toEqual([
      { start: 1.5, text: "第一句" },
      { start: 5, text: "第二句" },
    ]);
    expect(parseLrc("")).toBeNull();
  });

  it("applySongMetadata 拼专辑封面与歌手头像", () => {
    const meta = applySongMetadata({
      name: "晴天",
      album: { mid: "002eFUFm2XYZ7z" },
      singer: [{ name: "周杰伦", mid: "0025NhlN2yWrP4" }],
    });
    expect(meta.title).toBe("晴天");
    expect(meta.cover).toBe("https://y.qq.com/music/photo_new/T002R800x800M000002eFUFm2XYZ7z.jpg");
    expect(meta.author).toBe("周杰伦");
    expect(meta.avatar).toBe("https://y.qq.com/music/photo_new/T001R300x300M0000025NhlN2yWrP4.jpg");
  });

  it("extractMvStreams mp4/hls 合并按清晰度降序去重并升级 https", () => {
    const streams = extractMvStreams({
      mp4: [
        { filetype: 3, url: ["http://a.qq.com/fhd.mp4"] },
        { filetype: 1, url: ["https://a.qq.com/sd.mp4"] },
        { filetype: 2, url: ["https://a.qq.com/hd.mp4"], code: 0 },
        { filetype: 2, url: ["https://a.qq.com/hd.mp4"] },
      ],
      hls: [{ newFileType: 5, m3u8: "https://a.qq.com/x.m3u8" }],
    });
    expect(streams).toEqual([
      "https://a.qq.com/x.m3u8",
      "http://a.qq.com/fhd.mp4".replace(/^http:/, "https:"),
      "https://a.qq.com/hd.mp4",
      "https://a.qq.com/sd.mp4",
    ]);
  });
});

describe("qqmusic 解析器", () => {
  it("歌曲链接 → musicu.fcg → 音频直链 + LRC 歌词", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html>song page</html>", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            songinfo: {
              data: {
                track_info: {
                  name: "晴天",
                  album: { mid: "002eFUFm2XYZ7z" },
                  singer: [{ name: "周杰伦", mid: "0025NhlN2yWrP4" }],
                },
              },
            },
            playUrl: {
              data: {
                sip: ["http://ws.stream.qqmusic.qq.com/"],
                midurlinfo: [{ purl: "M50000.mp3?guid=x" }],
              },
            },
            lyric: {
              data: { lyric: Buffer.from("[00:01.00]故事的小黄花").toString("base64") },
            },
          }),
          { status: 200 }
        )
      );

    const result = await qqmusic("https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.name).toBe("晴天");
    expect(result.data.author).toBe("周杰伦");
    expect(result.data.url).toBe("https://ws.stream.qqmusic.qq.com/M50000.mp3?guid=x");
    expect(result.data.audioUrl).toBe(result.data.url);
    expect(result.data.lyrics).toBe("[00:01.00]故事的小黄花");
    expect(result.data.cover).toContain("T002R800x800M000002eFUFm2XYZ7z.jpg");
    // 第 2 跳是 musicu.fcg，三模块合并请求
    const body = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(body.playUrl.method).toBe("CgiGetVkey");
    expect(body.lyric.method).toBe("GetPlayLyricInfo");
  });

  it("MV 链接 → 多档 MP4 取最高", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html>mv page</html>", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            mvInfo: {
              data: {
                v001: { name: "MV标题", cover_pic: "https://y.qq.com/cover.jpg", singers: [{ name: "歌手", picurl: "https://y.qq.com/s.jpg" }] },
              },
            },
            mvUrl: {
              data: {
                v001: { mp4: [{ filetype: 2, url: ["https://mv.qq.com/hd.mp4"] }, { filetype: 3, url: ["https://mv.qq.com/fhd.mp4"] }] },
              },
            },
          }),
          { status: 200 }
        )
      );

    const result = await qqmusic("https://y.qq.com/n/ryqq/mv/v001");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("MV标题");
    expect(result.data.url).toBe("https://mv.qq.com/fhd.mp4");
    expect(result.data.videos).toHaveLength(2);
  });

  it("付费歌曲无完整音频 → 404 明确提示", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html></html>", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            songinfo: { data: { track_info: { name: "付费歌", singer: [] } } },
            playUrl: { data: { sip: [], midurlinfo: [{ purl: "" }] } },
          }),
          { status: 200 }
        )
      );

    const result = await qqmusic("https://y.qq.com/n/ryqq/songDetail/00abc");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("会员/付费");
  });

  it("非 QQ 音乐链接直接拒绝", async () => {
    const result = await qqmusic("https://music.163.com/song?id=1");
    expect(result.code).toBe(400);
  });
});
