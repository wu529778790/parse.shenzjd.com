import { afterEach, describe, expect, it, vi } from "vitest";
import songguo, {
  buildDetailParams,
  extractMedia,
  extractStory,
} from "@/lib/parsers/songguo";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

/** 短链 302 跟随：200 Response + 重写 res.url（不要造 302，res.ok 会为 false） */
function redirectResponse(finalUrl, body = "") {
  const res = new Response(body, { status: 200 });
  Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

function sampleStory() {
  return {
    title: "森林小熊的一天",
    creator: { nickname: "松果作者", user_id: 1024, avatar: "https://img/avatar.jpg" },
    images: [
      {
        url: "https://img/p1.jpg",
        video_url: "https://vod/p1.mp4",
        video_cover_url: "https://img/p1-cover.jpg",
      },
      { url: "https://img/p2.jpg", video_url: "https://vod/p2.mp4" },
    ],
    cover_uri: "https://img/whole-cover.jpg",
    dubbing: { h5_audio: { audio_url: "https://audio/dub.mp3" } },
  };
}

describe("songguo 纯函数", () => {
  it("buildDetailParams：query、/story/{id} 路径、短码缺 ID 三种形态", () => {
    expect(
      buildDetailParams(
        "https://m.pineconemoment.com/h5/share/story/999?item_type=2&sharer_id=8&channel=wx"
      )
    ).toEqual({ item_id: "999", item_type: "2", sharer_id: "8", channel: "wx" });
    expect(
      buildDetailParams("https://m.pineconemoment.com/h5/share/story/888")
    ).toEqual({ item_id: "888", item_type: "1" });
    expect(
      buildDetailParams(
        "https://m.pineconemoment.com/h5/share/story/777?story_type=3&story_id=777&style_id=5"
      )
    ).toEqual({ item_id: "777", item_type: "3", style_id: "5" });
    expect(buildDetailParams("https://m.pineconemoment.com/o/abcd")).toBeNull();
    expect(buildDetailParams("not-a-url")).toBeNull();
  });

  it("extractStory：code 0/200 通过，其它拒绝；comic 兜底", () => {
    expect(extractStory({ code: 0, data: { story: sampleStory() } })).toEqual(sampleStory());
    expect(extractStory({ code: 200, data: { interactive_comic: { title: "漫画" } } })).toEqual({
      title: "漫画",
    });
    expect(extractStory({ code: 500, msg: "fail" })).toBeNull();
    expect(extractStory(null)).toBeNull();
  });

  it("extractMedia：视频去重、封面择优、音频提取", () => {
    const media = extractMedia(sampleStory());
    expect(media.title).toBe("森林小熊的一天");
    expect(media.author).toBe("松果作者");
    expect(media.avatar).toBe("https://img/avatar.jpg");
    expect(media.cover).toBe("https://img/p1-cover.jpg");
    expect(media.videos).toEqual(["https://vod/p1.mp4", "https://vod/p2.mp4"]);
    expect(media.images).toEqual(["https://img/p1.jpg", "https://img/p2.jpg"]);
    expect(media.audioUrl).toBe("https://audio/dub.mp3");

    const bare = extractMedia({
      sharer: { nickname: "分享者" },
      images: [{ url: "https://img/only.jpg" }],
    });
    expect(bare.author).toBe("分享者");
    expect(bare.cover).toBe("https://img/only.jpg");
    expect(bare.videos).toEqual([]);
    expect(bare.audioUrl).toBe("");
  });
});

describe("songguo 解析器", () => {
  it("短链跟随 + 详情接口 → 多页视频与配音音频", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        redirectResponse(
          "https://m.pineconemoment.com/h5/share/story/999?item_type=1&sharer_id=8"
        )
      )
      .mockResolvedValueOnce(apiResponse({ code: 0, data: { story: sampleStory() } }));

    const result = await songguo("https://m.pineconemoment.com/o/abcd");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("森林小熊的一天");
    expect(result.data.author).toBe("松果作者");
    expect(result.data.url).toBe("https://vod/p1.mp4");
    expect(result.data.videos).toHaveLength(2);
    expect(result.data.images).toEqual(["https://img/p1.jpg", "https://img/p2.jpg"]);
    expect(result.data.audioUrl).toBe("https://audio/dub.mp3");
    // 第二跳是详情接口，参数取自重定向后的分享页 URL
    expect(global.fetch.mock.calls[1][0]).toContain(
      "https://m.pineconemoment.com/share/item/detail?item_id=999"
    );
    expect(global.fetch.mock.calls[1][0]).toContain("sharer_id=8");
  });

  it("纯图集作品（无 video_url）→ image 形态", async () => {
    const story = sampleStory();
    for (const img of story.images) delete img.video_url;
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://m.pineconemoment.com/h5/share/story/1"))
      .mockResolvedValueOnce(apiResponse({ code: 200, data: { story } }));

    const result = await songguo("https://m.pineconemoment.com/o/abcd");
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img/p1.jpg");
    expect(result.data.videos).toBeUndefined();
  });

  it("仅配音音频 → music 形态", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://m.pineconemoment.com/h5/share/story/1"))
      .mockResolvedValueOnce(
        apiResponse({
          code: 0,
          data: {
            story: {
              title: "晚安故事",
              images: [],
              dubbing: { h5_audio: { audio_url: "https://audio/dub.mp3" } },
            },
          },
        })
      );

    const result = await songguo("https://m.pineconemoment.com/o/abcd");
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.url).toBe("https://audio/dub.mp3");
  });

  it("作品不存在（code 非 0/200）→ 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://m.pineconemoment.com/h5/share/story/1"))
      .mockResolvedValueOnce(apiResponse({ code: 404, msg: "not found" }));

    const result = await songguo("https://m.pineconemoment.com/o/abcd");
    expect(result.code).toBe(404);
  });

  it("短链缺作品 ID → 400；非松果链接直接拒绝", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://m.pineconemoment.com/home"));
    expect((await songguo("https://m.pineconemoment.com/o/abcd")).code).toBe(400);
    expect((await songguo("https://example.com/o/abcd")).code).toBe(400);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("详情接口 HTTP 失败 → 400", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://m.pineconemoment.com/h5/share/story/1"))
      .mockResolvedValueOnce(new Response("", { status: 502 }));
    const result = await songguo("https://m.pineconemoment.com/o/abcd");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("HTTP 502");
  });
});
