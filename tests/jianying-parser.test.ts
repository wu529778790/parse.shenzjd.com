import { afterEach, describe, expect, it, vi } from "vitest";
import jianying, {
  md5Hex,
  extractJianyingParams,
  buildJianyingSign,
  buildCapcutSign,
  pickCapcutVideo,
  pickCapcutCover,
  findVid,
  resolveUnwatermarkedUrl,
} from "@/lib/parsers/jianying";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("jianying 纯函数", () => {
  it("md5Hex 输出小写十六进制（已知向量）", () => {
    expect(md5Hex("hello")).toBe("5d41402abc4b2a76b9719d911017c592");
    expect(md5Hex("剪映")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("签名与 Python 参考实现的 MD5 固定向量一致", () => {
    // 与 ucmao/media-parser Python 实现用同一明文对齐
    expect(buildJianyingSign(1735689600)).toBe("7853a381990d4ed58507c4db26742eff");
    expect(buildCapcutSign(1735689600, "/lv/v1/coordination/cluster_list")).toBe(
      "a625db1b30ddecb99f5c018561b46c58"
    );
    expect(buildCapcutSign(1735689600, "/lv/v1/coordination/share_detail_query")).toBe(
      "c4c6408a9f970d88eed649a84e105795"
    );
  });

  it("extractJianyingParams 识别剪映模板 / CapCut 分享", () => {
    expect(
      extractJianyingParams(
        "https://lv.ulikecam.com/activity/lv/sharevideo?template_id=7631885529415568665&item_type=2"
      )
    ).toEqual({ shareType: "jianying", targetId: "7631885529415568665", itemType: 2 });
    expect(
      extractJianyingParams("https://lv.ulikecam.com/activity/lv/sharevideo?template_id=123")
    ).toEqual({ shareType: "jianying", targetId: "123", itemType: 0 });
    expect(
      extractJianyingParams("https://www.capcut.cn/share/7678345113499604249?t=1")
    ).toEqual({ shareType: "capcut", targetId: "7678345113499604249", itemType: 0 });
    expect(extractJianyingParams("https://www.capcut.cn/share/abc")).toEqual({
      shareType: "capcut",
      targetId: "",
      itemType: 0,
    });
    expect(extractJianyingParams("bad-url")).toEqual({
      shareType: null,
      targetId: "",
      itemType: 0,
    });
  });

  it("pickCapcutVideo / pickCapcutCover 择优", () => {
    const data = {
      normal_video: { player_480p: { main_url: "https://v/480.mp4" } },
      video: { player_720p: { main_url: "https://v/v720.mp4" } },
      cover_image: {
        preview_1080p_url: "",
        preview_720p_url: "https://p/720.jpg",
        preview_360p_url: "https://p/360.jpg",
      },
    };
    // normal_video 的 480p 优先于 video 的 720p
    expect(pickCapcutVideo(data)).toBe("https://v/480.mp4");
    expect(pickCapcutCover(data)).toBe("https://p/720.jpg");
    expect(pickCapcutVideo({})).toBe("");
    expect(pickCapcutVideo(null)).toBe("");
    expect(pickCapcutCover({ cover_image: {} })).toBe("");
  });

  it("findVid 从 MP4 头部字节提取 vid", () => {
    expect(findVid("xxudta\x00vid:v0d20fg1000abc\x00more")).toBe("v0d20fg1000abc");
    expect(findVid("no-vid-here")).toBe("");
    expect(findVid("")).toBe("");
  });

  it("resolveUnwatermarkedUrl 提取 vid 后跟随 302；无 vid 降级预览流", async () => {
    // 成功：Range 请求带 vid 元数据 → HEAD 302 Location
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode("\x00udta\x00vid:v0abc123XYZ\x00"), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://www.douyinvod.com/clean.mp4" },
        })
      );
    const clean = await resolveUnwatermarkedUrl("https://preview/watermark.mp4");
    expect(clean).toBe("https://www.douyinvod.com/clean.mp4");
    expect(global.fetch.mock.calls[0][1].headers.Range).toBe("bytes=0-131072");
    expect(global.fetch.mock.calls[1][0]).toContain("video_id=v0abc123XYZ");
    expect(global.fetch.mock.calls[1][0]).toContain("watermark=0");

    // 降级：头部无 vid → 返回原预览流
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new TextEncoder().encode("\x00no-vid"), { status: 200 }));
    expect(await resolveUnwatermarkedUrl("https://preview/watermark.mp4")).toBe(
      "https://preview/watermark.mp4"
    );

    // 降级：网络异常 → 返回原预览流
    global.fetch = vi.fn().mockRejectedValue(new Error("boom"));
    expect(await resolveUnwatermarkedUrl("https://preview/watermark.mp4")).toBe(
      "https://preview/watermark.mp4"
    );
  });
});

describe("jianying 解析器", () => {
  it("剪映模板 → 模板接口 + vid 反解 → 无水印直链", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            templates: [
              {
                title: "夏日氛围感模板",
                cover_url: "https://p/cover.jpg",
                video_url: "https://preview/watermark.mp4",
                music_info: { play_url: "https://m/bgm.mp3" },
                author: { name: "剪映创作者", uid: 42, avatar: "https://p/a.jpg" },
              },
            ],
          },
        })
      )
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode("udta vid:v0tpl998877665"), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://www.douyinvod.com/no-wm.mp4" },
        })
      );

    const result = await jianying(
      "https://lv.ulikecam.com/activity/lv/sharevideo?template_id=7631885529415568665"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("夏日氛围感模板");
    expect(result.data.author).toBe("剪映创作者");
    expect(result.data.avatar).toBe("https://p/a.jpg");
    expect(result.data.cover).toBe("https://p/cover.jpg");
    expect(result.data.url).toBe("https://www.douyinvod.com/no-wm.mp4");
    expect(result.data.audioUrl).toBe("https://m/bgm.mp3");
    // 第一跳为模板详情接口，body 携带 template_id
    expect(global.fetch.mock.calls[0][0]).toContain("lv-api.ulikecam.com");
    expect(global.fetch.mock.calls[0][1].body).toContain("7631885529415568665");
    expect(global.fetch.mock.calls[0][1].headers.sign).toMatch(/^[0-9a-f]{32}$/);
  });

  it("vid 探测失败时降级带水印预览流，仍返回 200", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          data: { templates: [{ title: "模板B", video_url: "https://preview/b.mp4" }] },
        })
      )
      .mockResolvedValueOnce(new Response(new TextEncoder().encode("plain-bytes"), { status: 200 }));

    const result = await jianying("https://lv.ulikecam.com/x?template_id=888");
    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://preview/b.mp4");
  });

  it("模板不存在 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { templates: [] } }));
    const result = await jianying("https://lv.ulikecam.com/x?template_id=404");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("不存在或已下架");
  });

  it("CapCut 协作分享 → cluster_list + share_detail_query 两阶段", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ data: { share_info_list: [{ share_id: "inner-999" }] } })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            file_name: "协作项目",
            uploader_name: "CapCut用户",
            normal_video: {
              player_720p: { main_url: "https://v/capcut720.mp4" },
              player_480p: { main_url: "https://v/capcut480.mp4" },
            },
            cover_image: { preview_1080p_url: "https://p/cc.jpg" },
          },
        })
      );

    const result = await jianying("https://www.capcut.cn/share/7678345113499604249?t=1");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("协作项目");
    expect(result.data.author).toBe("CapCut用户");
    expect(result.data.cover).toBe("https://p/cc.jpg");
    expect(result.data.url).toBe("https://v/capcut720.mp4");
    // 两跳均为 capcut.cn 协作接口，第二跳使用内层 share_id
    expect(global.fetch.mock.calls[0][0]).toContain("cluster_list");
    expect(global.fetch.mock.calls[0][1].body).toContain("7678345113499604249");
    expect(global.fetch.mock.calls[1][0]).toContain("share_detail_query");
    expect(global.fetch.mock.calls[1][1].body).toContain("inner-999");
    expect(global.fetch.mock.calls[0][1].headers.pf).toBe("7");
  });

  it("CapCut 详情为空 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { share_info_list: [] } }))
      .mockResolvedValueOnce(jsonResponse({ data: {} }));
    const result = await jianying("https://www.capcut.cn/share/123");
    expect(result.code).toBe(404);
  });

  it("非剪映/CapCut 链接 / 非法输入 → 400", async () => {
    expect((await jianying("https://v.douyin.com/abc")).code).toBe(400);
    expect((await jianying("https://www.capcut.cn/other")).code).toBe(400);
    expect((await jianying("not-a-url")).code).toBe(400);
    expect(
      (await jianying("https://lv.ulikecam.com/activity/lv/sharevideo")).code
    ).toBe(400);
  });
});
