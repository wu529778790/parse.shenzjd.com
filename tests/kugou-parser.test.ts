import { afterEach, describe, expect, it, vi } from "vitest";
import kugou, {
  detectMedia,
  buildMvSignedParams,
  extractMvStreams,
  parsePhpParam,
  parseSmartyData,
} from "@/lib/parsers/kugou";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("kugou 纯函数", () => {
  it("detectMedia 识别 MV hash / 歌曲 chain / PC mv 页", () => {
    expect(detectMedia("https://m.kugou.com/mv/?hash=abcdefabcdefabcdefabcdefabcdefab")).toEqual({
      type: "mv",
      id: "abcdefabcdefabcdefabcdefabcdefab",
    });
    expect(
      detectMedia("https://www.kugou.com/mvweb/html/mv_abcdefabcdefabcdefabcdefabcdefab.html")
    ).toEqual({ type: "mv", id: "abcdefabcdefabcdefabcdefabcdefab" });
    expect(detectMedia("https://m.kugou.com/share/song.html?chain=xyz789")).toEqual({
      type: "song",
      id: "xyz789",
    });
    expect(detectMedia("https://m.kugou.com/share/xyz789.html")).toEqual({
      type: "song",
      id: "xyz789",
    });
    expect(detectMedia("https://m.kugou.com/other.html").type).toBeNull();
  });

  it("buildMvSignedParams 参数排序 + MD5 签名", () => {
    const params = buildMvSignedParams("abc123", "1767100000000");
    expect(params.signature).toMatch(/^[0-9a-f]{32}$/);
    // 同输入稳定
    expect(buildMvSignedParams("abc123", "1767100000000").signature).toBe(params.signature);
    // hash 不同则签名不同
    expect(buildMvSignedParams("abc124", "1767100000000").signature).not.toBe(params.signature);
  });

  it("extractMvStreams 按 SQ/RQ/LE/SD 顺序", () => {
    expect(
      extractMvStreams({
        rq: { downurl: "https://v/rq.mp4" },
        sq: { downurl: "https://v/sq.mp4" },
        sd: { downurl: "bad" },
        le: { downurl: "https://v/le.mp4", backupdownurl: ["https://v/le-bk.mp4"] },
      })
    ).toEqual(["https://v/sq.mp4", "https://v/rq.mp4", "https://v/le.mp4"]);
  });

  it("parsePhpParam 免费歌曲取直链，付费不给音频", () => {
    const free = parsePhpParam(
      `var phpParam = ${JSON.stringify({
        song_info: {
          data: {
            songName: "免费歌",
            album_img: "https://imge.kugou.com/{size}/cover.jpg",
            pay_type: 0,
            url: "https://fs.web.kugou.com/song.mp3",
            authors: [{ author_name: "歌手", author_id: 1, avatar: "https://imge.kugou.com/{size}/a.jpg" }],
          },
        },
      })};`
    );
    expect(free.title).toBe("免费歌");
    expect(free.audioUrl).toBe("https://fs.web.kugou.com/song.mp3");
    expect(free.cover).toBe("https://imge.kugou.com/400/cover.jpg");
    expect(free.author).toBe("歌手");

    const paid = parsePhpParam(
      `var phpParam = ${JSON.stringify({
        song_info: { data: { songName: "付费歌", pay_type: 1, url: "https://fs.web.kugou.com/song.mp3" } },
      })};`
    );
    expect(paid.audioUrl).toBe("");

    const trial = parsePhpParam(
      `var phpParam = ${JSON.stringify({
        song_info: { data: { songName: "试听", error: "vip", url: "https://fs.web.kugou.com/t.mp3" } },
      })};`
    );
    expect(trial.audioUrl).toBe("");
  });

  it("parseSmartyData 元数据兜底", () => {
    const data = parseSmartyData(
      `var dataFromSmarty = ${JSON.stringify([{ song_name: "歌名", author_name: "作者", author_id: 9 }])};`
    );
    expect(data.title).toBe("歌名");
    expect(data.author).toBe("作者");
    expect(parseSmartyData("<html></html>")).toBeNull();
  });
});

describe("kugou 解析器", () => {
  it("MV → infov2 签名请求 → SQ/RQ/LE/SD 直链", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        errcode: 0,
        songname: "酷狗 MV",
        singer: "酷狗歌手",
        id: 12345,
        mvicon: "https://imge.kugou.com/{size}/mv.jpg",
        mvdata: {
          sq: { downurl: "https://mv.kugou.com/sq.mp4" },
          rq: { downurl: "https://mv.kugou.com/rq.mp4" },
        },
      })
    );

    const result = await kugou("https://m.kugou.com/mv/?hash=abcdefabcdefabcdefabcdefabcdefab");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("酷狗 MV");
    expect(result.data.author).toBe("酷狗歌手");
    expect(result.data.cover).toBe("https://imge.kugou.com/400/mv.jpg");
    expect(result.data.url).toBe("https://mv.kugou.com/sq.mp4");
    expect(result.data.videos).toHaveLength(2);
    // 签名参数齐全
    const reqUrl = new URL(global.fetch.mock.calls[0][0]);
    expect(reqUrl.searchParams.get("signature")).toMatch(/^[0-9a-f]{32}$/);
    expect(reqUrl.searchParams.get("hash")).toBe("abcdefabcdefabcdefabcdefabcdefab");
  });

  it("歌曲 chain → phpParam 免费直链", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        `var phpParam = ${JSON.stringify({
          song_info: {
            data: {
              songName: "免费歌",
              album_img: "https://imge.kugou.com/{size}/cover.jpg",
              pay_type: 0,
              url: "https://fs.web.kugou.com/song.mp3",
              authors: [{ author_name: "歌手甲" }],
            },
          },
        })};`,
        { status: 200 }
      )
    );

    const result = await kugou("https://m.kugou.com/share/song.html?chain=xyz789");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.name).toBe("免费歌");
    expect(result.data.url).toBe("https://fs.web.kugou.com/song.mp3");
    expect(result.data.audioUrl).toBe(result.data.url);
  });

  it("付费歌曲 → 404 明确提示", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        `var phpParam = ${JSON.stringify({
          song_info: { data: { songName: "付费歌", pay_type: 1, url: "https://fs.web.kugou.com/x.mp3" } },
        })};`,
        { status: 200 }
      )
    );

    const result = await kugou("https://m.kugou.com/share/song.html?chain=xyz789");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("付费/试听");
  });

  it("分享页无数据 → 404", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(new Response("<html>空</html>", { status: 200 }));
    const result = await kugou("https://m.kugou.com/share/song.html?chain=xyz789");
    expect(result.code).toBe(404);
  });

  it("非酷狗链接直接拒绝", async () => {
    const result = await kugou("https://music.163.com/song?id=1");
    expect(result.code).toBe(400);
  });
});
