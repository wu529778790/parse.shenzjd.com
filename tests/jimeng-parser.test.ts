import { afterEach, describe, expect, it, vi } from "vitest";
import jimeng, {
  bestTranscodedUrl,
  extractItemId,
  extractItemIdFromHtml,
  formatCampaignData,
  formatItemDetail,
  pickQualityUrl,
  sanitizeVideoUrl,
} from "@/lib/parsers/jimeng";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function redirectResponse(finalUrl) {
  const res = new Response(null, { status: 302 });
  Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

const ITEM_ID = "7631885529415568665";
const ITEM_URL = `https://jimeng.jianying.com/ai-tool/share/item/${ITEM_ID}`;

// 与 get_item_info 返回同构：common_attr + author + video + image_infos
const ITEM_DETAIL = {
  common_attr: {
    title: "即梦生成的一只猫",
    description: "一只赛博朋克风格的猫",
    cover_url_map: { "720": "https://p/cover720.jpg", "4096": "https://p/cover4096.jpg" },
  },
  author: { name: "即梦作者", avatar_url: "https://p/avatar.jpg", uid: "10001" },
  video: {
    origin_video: { video_url: "https://v/origin.mp4" },
    transcoded_video: {
      origin: {
        video_url: "https://v/origin.mp4?lr=exp&cd=0%7C0%7C1%7C3",
        width: 1080,
        height: 1920,
        br: 2000,
      },
      "720p": { video_url: "https://v/720.mp4", width: 720, height: 1280, br: 800 },
    },
  },
  image_infos: [
    { image_url_map: { "720": "https://p/i720.jpg", original: "https://p/iori.jpg" } },
    "https://p/plain.jpg",
  ],
};

const CAMPAIGN_DATA = {
  page_info: {
    creation: {
      prompt: "即梦回流 prompt",
      metadata: {
        title: "回流标题",
        download_info: {
          watermark_ending_url: "https://v/ending.mp4?cd=0%7C0%7C1%7C3",
          url: "https://v/download.mp4?lr=exp",
        },
      },
    },
    user_info: { name: "回流作者", avatar_url: "https://p/u.jpg" },
    cover_url: "https://p/campaign-cover.jpg",
  },
};

describe("jimeng 纯函数", () => {
  it("extractItemId 支持 Query 与路径末段两种形态", () => {
    expect(extractItemId(`https://jimeng.jianying.com/ai-tool/share/item/${ITEM_ID}`)).toBe(ITEM_ID);
    expect(
      extractItemId("https://jimeng.jianying.com/activities/reflux/mproject?id=7683715084807376153&x=1")
    ).toBe("7683715084807376153");
    expect(extractItemId("https://jimeng.jianying.com/s/ztE5KHEMB_g/?t=0")).toBeNull();
    expect(extractItemId("not a url")).toBeNull();
    expect(extractItemId("")).toBeNull();
  });

  it("extractItemIdFromHtml 兼容多种注入字段名", () => {
    expect(extractItemIdFromHtml('window.data={"itemId":"7631885529415568665"}')).toBe(ITEM_ID);
    expect(extractItemIdFromHtml('{"published_item_id":"7412345678901234567"}')).toBe(
      "7412345678901234567"
    );
    expect(extractItemIdFromHtml("<html>nothing</html>")).toBeNull();
    expect(extractItemIdFromHtml("")).toBeNull();
  });

  it("sanitizeVideoUrl 移除 lr 参数并把 cd 水印位归零", () => {
    expect(sanitizeVideoUrl("https://v/a.mp4?lr=exp")).toBe("https://v/a.mp4");
    expect(sanitizeVideoUrl("https://v/a.mp4?lr=exp&br=1")).toBe("https://v/a.mp4?br=1");
    expect(sanitizeVideoUrl("https://v/a.mp4?br=1&lr=exp")).toBe("https://v/a.mp4?br=1");
    expect(sanitizeVideoUrl("https://v/a.mp4?cd=0%7C0%7C1%7C3")).toBe(
      "https://v/a.mp4?cd=0%7C0%7C0%7C3"
    );
    expect(sanitizeVideoUrl("https://v/a.mp4?cd=0|0|1|0")).toBe("https://v/a.mp4?cd=0|0|0|0");
    expect(sanitizeVideoUrl("")).toBe("");
  });

  it("pickQualityUrl 按 original → 4096 → 2400 → 1080 → 720 择优", () => {
    expect(pickQualityUrl({ "720": "a", "4096": "b", original: "c" })).toBe("c");
    expect(pickQualityUrl({ "720": "a", "1080": "b" })).toBe("b");
    expect(pickQualityUrl({ small: "a", tiny: "b" })).toBe("a");
    expect(pickQualityUrl(null)).toBe("");
    expect(pickQualityUrl({})).toBe("");
  });

  it("bestTranscodedUrl 按分辨率×码率择优", () => {
    expect(
      bestTranscodedUrl({
        "720p": { video_url: "https://v/720.mp4", width: 720, height: 1280, br: 800 },
        origin: { video_url: "https://v/origin.mp4", width: 1080, height: 1920, br: 2000 },
      })
    ).toBe("https://v/origin.mp4");
    expect(bestTranscodedUrl({ a: {}, b: { video_url: "" } })).toBe("");
    expect(bestTranscodedUrl(null)).toBe("");
  });

  it("formatItemDetail 提取视频/多档转码/封面/图集并清洗 URL", () => {
    const formatted = formatItemDetail(ITEM_DETAIL);
    expect(formatted.title).toBe("即梦生成的一只猫");
    expect(formatted.desc).toBe("一只赛博朋克风格的猫");
    expect(formatted.videoUrl).toBe("https://v/origin.mp4?cd=0%7C0%7C0%7C3");
    expect(formatted.videoList).toEqual([
      "https://v/origin.mp4?cd=0%7C0%7C0%7C3",
      "https://v/720.mp4",
    ]);
    expect(formatted.coverUrl).toBe("https://p/cover4096.jpg");
    expect(formatted.images).toEqual(["https://p/iori.jpg", "https://p/plain.jpg"]);
    expect(formatted.author).toEqual({
      nickname: "即梦作者",
      avatar: "https://p/avatar.jpg",
      authorId: "10001",
    });
  });

  it("formatCampaignData 优先取片尾水印版（主体无常驻角标）", () => {
    const formatted = formatCampaignData(CAMPAIGN_DATA);
    expect(formatted.title).toBe("回流标题");
    expect(formatted.videoUrl).toBe("https://v/ending.mp4?cd=0%7C0%7C0%7C3");
    expect(formatted.videoList).toEqual([
      "https://v/ending.mp4?cd=0%7C0%7C0%7C3",
      "https://v/download.mp4",
    ]);
    expect(formatted.coverUrl).toBe("https://p/campaign-cover.jpg");
    expect(formatted.author.nickname).toBe("回流作者");
  });

  it("formatCampaignData 无视频但有图集时输出图集", () => {
    const data = {
      page_info: {
        creation: { image_list: ["https://p/1.jpg", { image_url: "https://p/2.jpg" }] },
      },
    };
    const formatted = formatCampaignData(data);
    expect(formatted.videoUrl).toBe("");
    expect(formatted.images).toEqual(["https://p/1.jpg", "https://p/2.jpg"]);
  });
});

describe("jimeng 解析器", () => {
  it("社区作品长链 → get_item_info → 200 视频与图集", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ ret: 0, data: ITEM_DETAIL }));

    const result = await jimeng(ITEM_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("即梦生成的一只猫");
    expect(result.data.author).toBe("即梦作者");
    expect(result.data.avatar).toBe("https://p/avatar.jpg");
    expect(result.data.url).toBe("https://v/origin.mp4?cd=0%7C0%7C0%7C3");
    expect(result.data.videos).toHaveLength(2);
    expect(result.data.images).toEqual(["https://p/iori.jpg", "https://p/plain.jpg"]);

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain("/mweb/v1/get_item_info");
    expect(init.headers.appid).toBe("581595");
    expect(JSON.parse(init.body)).toEqual({ published_item_id: ITEM_ID });
  });

  it("生图作品（无视频）→ type=image", async () => {
    const detail = {
      common_attr: { title: "即梦生图", cover_url_map: { original: "https://p/cover.jpg" } },
      image_infos: [{ image_url_map: { original: "https://p/big.jpg" } }],
    };
    global.fetch = vi.fn().mockResolvedValueOnce(apiResponse({ ret: 0, data: detail }));

    const result = await jimeng(ITEM_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://p/big.jpg");
    expect(result.data.images).toEqual(["https://p/big.jpg"]);
  });

  it("ret=2032（同款项目 ID）→ 自动降级 campaign 回流接口", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        apiResponse({ ret: 2032, errmsg: "itemId not exist" })
      )
      .mockResolvedValueOnce(apiResponse({ err_no: 0, data: CAMPAIGN_DATA }));

    const result = await jimeng(ITEM_URL);

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("回流标题");
    expect(result.data.url).toBe("https://v/ending.mp4?cd=0%7C0%7C0%7C3");
    // 第二跳是 campaign landing_page，body 携带 item_id 与完整 query_params
    expect(global.fetch.mock.calls[1][0]).toContain("landing_page");
    const body = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(body.item_id).toBe(ITEM_ID);
    expect(body.query_params).toEqual({});
  });

  it("短链跟随 302 → 回流长链 → 降级 campaign → 200", async () => {
    const refluxUrl =
      "https://jimeng.jianying.com/activities/reflux/mproject?id=7683715084807376153&share_token=tok";
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse(refluxUrl))
      .mockResolvedValueOnce(
        apiResponse({ ret: 2032, errmsg: "itemId not exist" })
      )
      .mockResolvedValueOnce(apiResponse({ err_no: 0, data: CAMPAIGN_DATA }));

    const result = await jimeng("https://jimeng.jianying.com/s/ztE5KHEMB_g/?t=0");

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://v/ending.mp4?cd=0%7C0%7C0%7C3");
    // 回流 body 携带短链重定向后的 query_params 与 item_id
    const body = JSON.parse(global.fetch.mock.calls[2][1].body);
    expect(body.item_id).toBe("7683715084807376153");
    expect(body.query_params.share_token).toBe("tok");
  });

  it("非即梦链接直接拒绝 → 400", async () => {
    const result = await jimeng("https://jimeng.example.com/s/xxx");
    expect(result.code).toBe(400);
    expect(global.fetch).toBe(originalFetch);
  });

  it("无作品 ID 且接口无数据 → 400", async () => {
    const res = new Response("<html></html>", { status: 200 });
    Object.defineProperty(res, "url", { value: "https://jimeng.jianying.com/home" });
    global.fetch = vi.fn().mockResolvedValueOnce(res);

    const result = await jimeng("https://jimeng.jianying.com/home");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("作品 ID");
  });

  it("有 ID 但全部接口失败 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ ret: 1, errmsg: "other error" }));

    const result = await jimeng(ITEM_URL);
    expect(result.code).toBe(404);
  });

  it("接口成功但无任何媒体 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ ret: 0, data: { common_attr: {} } }));

    const result = await jimeng(ITEM_URL);
    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的媒体");
  });
});
