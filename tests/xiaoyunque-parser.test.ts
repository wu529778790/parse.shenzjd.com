import { afterEach, describe, expect, it, vi } from "vitest";
import xiaoyunque, {
  collectImages,
  collectVideos,
  extractQueryParams,
  pickCover,
  pickCurrentItem,
  pickTargetPage,
} from "@/lib/parsers/xiaoyunque";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const SHORT_URL = "https://xiaoyunque.jianying.com/s/ebmxLzUc87I/";
const FINAL_URL =
  "https://xiaoyunque.jianying.com/activities/pippit_share?inspiration_id=7647057288208977177&share_id=8899";
const API_URL =
  "https://xiaoyunque.jianying.com/luckycat/cn/jianying/campaign/v1/pippit/share/landing_page";

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function redirectResponse(finalUrl) {
  // fetch redirect:"follow" 最终返回落地页的 200 响应，仅 res.url 指向最终地址
  const res = new Response(null, { status: 200 });
  Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

describe("xiaoyunque 纯函数", () => {
  it("extractQueryParams 收集全部 query，无参数返回 null", () => {
    expect(extractQueryParams("https://x.jianying.com/a?inspiration_id=1&share_id=2")).toEqual({
      inspiration_id: "1",
      share_id: "2",
    });
    expect(extractQueryParams("https://x.jianying.com/s/abc/")).toBeNull();
    expect(extractQueryParams("bad")).toBeNull();
  });

  it("pickTargetPage 已知模板键优先，兜底取含 item_info 的节点", () => {
    const gen = { item_info: { title: "生成页" } };
    const insp = { item_info: { title: "灵感页" } };
    expect(pickTargetPage({ generate_page: gen, inspiration_page: insp })).toBe(gen);
    expect(pickTargetPage({ inspiration_page: insp })).toBe(insp);
    expect(pickTargetPage({ unknown_page: { other: 1 }, custom: { item_info: {} } })).toEqual({
      item_info: {},
    });
    expect(pickTargetPage({})).toEqual({});
    expect(pickTargetPage(null)).toEqual({});
  });

  it("pickCurrentItem item_list 按 current_index 取条目，非法索引回落 0", () => {
    const page = {
      item_list: [{ title: "第一条" }, { title: "第二条" }],
      current_index: 1,
      user_info: { nick_name: "节点作者" },
    };
    expect(pickCurrentItem(page)).toEqual({
      itemInfo: { title: "第二条" },
      userInfo: { nick_name: "节点作者" },
    });
    expect(pickCurrentItem({ ...page, current_index: 99 }).itemInfo.title).toBe("第一条");
    expect(pickCurrentItem({ ...page, current_index: -1 }).itemInfo.title).toBe("第一条");
    expect(pickCurrentItem({ item_info: { title: "单条" } })).toEqual({
      itemInfo: { title: "单条" },
      userInfo: {},
    });
  });

  it("collectImages 兼容 image_info 数组（dict/string）与 dict", () => {
    expect(
      collectImages({ image_info: [{ image_url: "https://i/1.png" }, "https://i/2.png"] })
    ).toEqual(["https://i/1.png", "https://i/2.png"]);
    expect(collectImages({ images: { url: "https://i/3.png" } })).toEqual(["https://i/3.png"]);
    expect(collectImages({})).toEqual([]);
  });

  it("collectVideos 顶层主视频在前、备选流去重", () => {
    expect(
      collectVideos({
        video_url: "https://v/main.mp4",
        video_info: [{ video_url: "https://v/main.mp4" }, { main_url: "https://v/alt.mp4" }],
      })
    ).toEqual(["https://v/main.mp4", "https://v/alt.mp4"]);
    expect(collectVideos({ video_info: { main_url: "https://v/only.mp4" } })).toEqual([
      "https://v/only.mp4",
    ]);
    expect(collectVideos({})).toEqual([]);
  });

  it("pickCover item_info 优先，回落 video_info", () => {
    expect(pickCover({ cover_url: "https://i/c.png" })).toBe("https://i/c.png");
    expect(
      pickCover({ video_info: [{ poster: "https://i/v.png" }] })
    ).toBe("https://i/v.png");
    expect(pickCover({})).toBe("");
  });
});

describe("xiaoyunque 解析器", () => {
  it("短链 → 302 展开 → landing_page 视频条目 → 200 video", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse(FINAL_URL))
      .mockResolvedValueOnce(
        apiResponse({
          err_no: 0,
          data: {
            page_info: {
              generate_page: {
                item_list: [
                  {
                    title: "AI 生成视频",
                    desc: "提示词文案",
                    video_url: "https://v/main.mp4",
                    video_info: [{ video_url: "https://v/alt.mp4" }],
                    cover_url: "https://i/cover.png",
                    author_info: { nick_name: "云雀作者", avatar_url: "https://a/p.png" },
                  },
                ],
                current_index: 0,
              },
            },
          },
        })
      );

    const result = await xiaoyunque(SHORT_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe("https://v/main.mp4");
    expect(result.data.videos).toHaveLength(2);
    expect(result.data.title).toBe("AI 生成视频");
    expect(result.data.desc).toBe("提示词文案");
    expect(result.data.author).toBe("云雀作者");
    expect(result.data.avatar).toBe("https://a/p.png");
    expect(result.data.cover).toBe("https://i/cover.png");
    // 第一跳短链重定向，第二跳 POST 落地页接口，载荷带落地页全部 query 参数
    expect(global.fetch.mock.calls[0][0]).toBe(SHORT_URL);
    const [apiUrl, init] = global.fetch.mock.calls[1];
    expect(apiUrl).toBe(API_URL);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body).query_params).toEqual({
      inspiration_id: "7647057288208977177",
      share_id: "8899",
    });
  });

  it("长链直接带参数 → inspiration_page 图集（origin_aigc 原图）→ 200 image", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        err_no: 0,
        data: {
          page_info: {
            inspiration_page: {
              item_info: {
                title: "AI 生图",
                image_info: [
                  {
                    image_url:
                      "https://p3-sign.douyinpic.com/a~tplv-wipe09lpyt-origin_aigc.image?x=1",
                  },
                  { image_url: "https://p3-sign.douyinpic.com/b~tplv-wipe09lpyt-origin_aigc.image" },
                ],
              },
              user_info: { nick_name: "画图的人" },
            },
          },
        },
      })
    );

    const result = await xiaoyunque(FINAL_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe(
      "https://p3-sign.douyinpic.com/a~tplv-wipe09lpyt-origin_aigc.image?x=1"
    );
    expect(result.data.images).toHaveLength(2);
    expect(result.data.author).toBe("画图的人");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("err_no 非 0 → 404 带平台 err_tips", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse(FINAL_URL))
      .mockResolvedValueOnce(apiResponse({ err_no: 1201, err_tips: "分享已过期" }));

    const result = await xiaoyunque(SHORT_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("分享已过期");
  });

  it("无媒体 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse(FINAL_URL))
      .mockResolvedValueOnce(
        apiResponse({ err_no: 0, data: { page_info: { generate_page: { item_info: {} } } } })
      );

    const result = await xiaoyunque(SHORT_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的媒体");
  });

  it("非小云雀域名 / 无参数链接 → 400 不请求接口", async () => {
    global.fetch = vi.fn();
    expect((await xiaoyunque("https://example.com/s/abc/")).code).toBe(400);
    expect((await xiaoyunque("https://xiaoyunque.jianying.com/home")).code).toBe(400);
    expect((await xiaoyunque("not-a-url")).code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
