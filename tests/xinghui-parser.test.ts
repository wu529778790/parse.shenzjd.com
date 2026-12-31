import { afterEach, describe, expect, it, vi } from "vitest";
import xinghui, {
  extractShareParams,
  extractShareMedia,
  pickAvatar,
  pickImageUrl,
} from "@/lib/parsers/xinghui";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const SHORT_URL = "https://www.butterflyai.cn/s/gQ0EXE9BJsw/";
const FINAL_URL =
  "https://www.butterflyai.cn/share/record?share_code=PRr8gE3n3eENtAl5FOtN&is_mine=1&share_id=12345";
const API_URL =
  "https://www.butterflyai.cn/butterfly/community/v1/share/record/get?aid=564650";

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function redirectResponse(finalUrl) {
  // fetch redirect:"follow" 最终返回落地页的 200 响应，仅 res.url 指向最终地址
  const res = new Response(null, { status: 200 });
  Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

/** 图片对象：无水印原画 no_wm_download_url 优先于带水印 download_url */
const IMG = {
  no_wm_download_url: "https://p.butterflyai.cn/img_nowm.png",
  download_url: "https://p.butterflyai.cn/img_wm.png",
  image_url: "https://p.butterflyai.cn/img_small.png",
};

function mockShortLinkThenApi(record) {
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce(redirectResponse(FINAL_URL))
    .mockResolvedValueOnce(apiResponse({ status_info: { status_code: 0 }, share_record: record }));
}

describe("xinghui 纯函数", () => {
  it("extractShareParams 识别长链参数、短链 code 与无效链接", () => {
    expect(
      extractShareParams("https://www.butterflyai.cn/share/record?share_code=ABC&share_id=1")
    ).toEqual({ shareToken: "ABC", shareRecordId: "1", shortCode: "" });
    expect(extractShareParams(SHORT_URL)).toEqual({
      shareToken: "",
      shareRecordId: "",
      shortCode: "gQ0EXE9BJsw",
    });
    expect(extractShareParams("https://www.butterflyai.cn/home")).toBeNull();
    expect(extractShareParams("not-a-url")).toBeNull();
  });

  it("pickImageUrl 无水印原画优先", () => {
    expect(pickImageUrl(IMG)).toBe("https://p.butterflyai.cn/img_nowm.png");
    expect(pickImageUrl({ download_url: "https://p/x.png" })).toBe("https://p/x.png");
    expect(pickImageUrl("https://p/direct.png")).toBe("https://p/direct.png");
    expect(pickImageUrl({})).toBe("");
    expect(pickImageUrl(null)).toBe("");
  });

  it("pickAvatar 兼容多档对象与字符串", () => {
    expect(
      pickAvatar({ avatar: { large_url: "https://a/l.png", middle_url: "https://a/m.png" } })
    ).toBe("https://a/l.png");
    expect(pickAvatar({ avatar_url: "https://a/s.png" })).toBe("https://a/s.png");
    expect(pickAvatar({ avatar: "https://a/plain.png" })).toBe("https://a/plain.png");
    expect(pickAvatar({})).toBe("");
  });

  it("extractShareMedia 标题回落 effect_list、作者取 screen_name", () => {
    const media = extractShareMedia({
      artwork: { resource_list: [], cover_image_url: "https://p/cover.png" },
      prompt: "赛博朋克城市夜景",
      effect_list: [{ name: "AI 写真" }],
      creator: { screen_name: "画师小王", avatar: { large_url: "https://a/l.png" } },
      rendering_images: [IMG],
    });
    expect(media.title).toBe("AI 写真");
    expect(media.desc).toBe("赛博朋克城市夜景");
    expect(media.authorName).toBe("画师小王");
    expect(media.avatar).toBe("https://a/l.png");
    expect(media.cover).toBe("https://p/cover.png");
    expect(media.images).toEqual(["https://p.butterflyai.cn/img_nowm.png"]);
    expect(media.videoUrl).toBe("");
  });

  it("extractShareMedia 从 resource_list 提取视频与图集且去重", () => {
    const media = extractShareMedia({
      artwork: {
        title: "AI 视频",
        resource_list: [
          {
            video_resource: { rendering_videos: [{ video_url: "https://v/a.mp4" }] },
            image_resource: { rendering_images: [IMG, "https://p/dup.png"] },
          },
        ],
      },
      rendering_images: [IMG],
    });
    expect(media.videoUrl).toBe("https://v/a.mp4");
    expect(media.images).toEqual([
      "https://p.butterflyai.cn/img_nowm.png",
      "https://p/dup.png",
    ]);
  });
});

describe("xinghui 解析器", () => {
  it("短链 → 302 展开取 share_code → 接口图集（无水印优先）→ 200 image", async () => {
    mockShortLinkThenApi({
      artwork: { cover_image_url: "https://p/cover.png" },
      creator: { screen_name: "星绘用户", avatar: { large_url: "https://a/l.png" } },
      rendering_images: [IMG],
    });

    const result = await xinghui(SHORT_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://p.butterflyai.cn/img_nowm.png");
    expect(result.data.images).toHaveLength(1);
    expect(result.data.author).toBe("星绘用户");
    expect(result.data.avatar).toBe("https://a/l.png");
    expect(result.data.cover).toBe("https://p/cover.png");
    // 第一跳是短链重定向，第二跳是 POST 社区分享接口，载荷带 share_token
    expect(global.fetch.mock.calls[0][0]).toBe(SHORT_URL);
    const [apiUrl, init] = global.fetch.mock.calls[1];
    expect(apiUrl).toBe(API_URL);
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.share_token).toBe("PRr8gE3n3eENtAl5FOtN");
    expect(body.share_record_id).toBe("12345");
    expect(body.from_h5).toBe(true);
    expect(body.extra_params).toEqual({ aid: "564650", app_name: "星绘" });
  });

  it("长链直接带参数 → rendering_video → 200 video", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        status_info: { status_code: 0 },
        share_record: {
          artwork: { title: "AI 生成视频", cover_image_url: "https://p/vcover.png" },
          creator: { screen_name: "视频作者" },
          rendering_video: {
            video_url: "https://v/render.mp4",
            cover_image_url: "https://p/vcover2.png",
          },
          prompt: "一只奔跑的猫",
        },
      })
    );

    const result = await xinghui(FINAL_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v/render.mp4");
    expect(result.data.title).toBe("AI 生成视频");
    expect(result.data.desc).toBe("一只奔跑的猫");
    expect(result.data.author).toBe("视频作者");
    expect(result.data.cover).toBe("https://p/vcover.png");
    // 长链已带 share_code，无需重定向，直接请求接口
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("接口 status_code 非 0 → 404 内容失效", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({ status_info: { status_code: 404, status_msg: "分享已删除" } })
    );

    const result = await xinghui(FINAL_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("分享已删除");
  });

  it("接口无媒体 → 404", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({ status_info: { status_code: 0 }, share_record: { artwork: {} } })
    );

    const result = await xinghui(FINAL_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的媒体");
  });

  it("重定向后仍无分享参数 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      redirectResponse("https://www.butterflyai.cn/home")
    );

    const result = await xinghui(SHORT_URL);

    expect(result.code).toBe(400);
    expect(result.msg).toContain("share_code");
  });

  it("非星绘链接 / 非法输入 → 400", async () => {
    global.fetch = vi.fn();
    expect((await xinghui("https://example.com/a")).code).toBe(400);
    expect((await xinghui("not-a-url")).code).toBe(400);
    // 有效链接但无 share_code/share_id/短链 code → 直接拒绝，不请求接口
    const result = await xinghui("https://www.butterflyai.cn/share/record?is_mine=1");
    expect(result.code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
