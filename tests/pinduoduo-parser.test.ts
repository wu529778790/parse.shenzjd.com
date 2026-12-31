import { afterEach, describe, expect, it, vi } from "vitest";
import pinduoduo, {
  detectPddParams,
  extractOakShareUrl,
  extractRawData,
  extractGoodsMedia,
  extractFeedMedia,
} from "@/lib/parsers/pinduoduo";

const originalFetch = global.fetch;
const originalCookie = process.env.PINDUODUO_COOKIE;
afterEach(() => {
  global.fetch = originalFetch;
  if (originalCookie === undefined) delete process.env.PINDUODUO_COOKIE;
  else process.env.PINDUODUO_COOKIE = originalCookie;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("pinduoduo 纯函数", () => {
  it("detectPddParams 识别多多视频 / 评价秀 / 普通商品", () => {
    expect(
      detectPddParams(
        "https://mobile.yangkeduo.com/fyxmkief.html?feed_id=6960355310530660128&goods_id=123"
      )
    ).toMatchObject({ type: "feed", feedId: "6960355310530660128", goodsId: "123" });
    expect(
      detectPddParams(
        "https://mobile.yangkeduo.com/mall_quality_assurance.html?goods_id=1&review_id=2&_oak_share_url=https%3A%2F%2Fimg.pddpic.com%2Fa.jpeg"
      )
    ).toMatchObject({
      type: "share",
      goodsId: "1",
      reviewId: "2",
      oakShareUrl: "https://img.pddpic.com/a.jpeg",
    });
    expect(
      detectPddParams("https://mobile.yangkeduo.com/goods.html?goods_id=88")
    ).toMatchObject({ type: "goods", goodsId: "88" });
    expect(detectPddParams("https://www.taobao.com/item?id=1")).toBeNull();
    expect(detectPddParams("https://mobile.yangkeduo.com/index.html")).toBeNull();
  });

  it("extractOakShareUrl 解码落地 URL 参数", () => {
    expect(
      extractOakShareUrl(
        "https://mobile.yangkeduo.com/mall_quality_assurance.html?_oak_share_url=https%3A%2F%2Fimg.pddpic.com%2Fa.jpeg"
      )
    ).toBe("https://img.pddpic.com/a.jpeg");
    expect(extractOakShareUrl("https://mobile.yangkeduo.com/goods.html")).toBe("");
  });

  it("extractRawData 提取 window.rawData SSR 数据", () => {
    const html = `<script>window.rawData = {"store":{"initDataObj":{"goods":{"goods_name":"T恤"}}}};</script>`;
    expect(extractRawData(html)?.store.initDataObj.goods.goods_name).toBe("T恤");
    expect(extractRawData("window.rawData = null;")).toBeNull();
    expect(extractRawData("<html></html>")).toBeNull();
  });

  it("extractGoodsMedia 提取商品轮播图与视频", () => {
    const goods = extractGoodsMedia({
      store: {
        initDataObj: {
          goods: {
            goods_name: "夏季T恤",
            banner: ["https://img.pddpic.com/1.jpg", { url: "https://img.pddpic.com/2.jpg" }],
            video: { url: "https://v.pddpic.com/a.mp4" },
            hd_thumb_url: "https://img.pddpic.com/t.jpg",
          },
        },
      },
    });
    expect(goods).toEqual({
      title: "夏季T恤",
      images: ["https://img.pddpic.com/1.jpg", "https://img.pddpic.com/2.jpg"],
      videoUrl: "https://v.pddpic.com/a.mp4",
      cover: "https://img.pddpic.com/t.jpg",
    });
    expect(extractGoodsMedia({ store: { initDataObj: { needLogin: true } } })).toBeNull();
  });

  it("extractFeedMedia 择优提取视频/封面/作者", () => {
    const media = extractFeedMedia({
      feedMedia: [
        { mediaType: 2, url: "https://img.pddpic.com/cover.jpg" },
        { mediaType: 1, url: "https://v.pddpic.com/video.mp4" },
      ],
      feedTitle: "多多视频标题",
      author_info: { authorName: "视频作者", avatar: "https://img.pddpic.com/a.jpg" },
    });
    expect(media).toEqual({
      title: "多多视频标题",
      videoUrl: "https://v.pddpic.com/video.mp4",
      cover: "https://img.pddpic.com/cover.jpg",
      author: { nickname: "视频作者", avatar: "https://img.pddpic.com/a.jpg" },
    });
    // 字段兜底：h5_auto_play_url
    expect(extractFeedMedia({ h5_auto_play_url: "https://v.pddpic.com/b.mp4" }).videoUrl).toBe(
      "https://v.pddpic.com/b.mp4"
    );
    expect(extractFeedMedia(null)).toBeNull();
  });
});

describe("pinduoduo 解析器", () => {
  it("评价秀分享 → _oak_share_url 高清原图（免 Cookie）", async () => {
    global.fetch = vi.fn();
    const result = await pinduoduo(
      "https://mobile.yangkeduo.com/mall_quality_assurance.html?goods_id=100&review_id=7&_oak_share_url=https%3A%2F%2Fimg.pddpic.com%2Freal.jpeg"
    );
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img.pddpic.com/real.jpeg");
    expect(result.data.cover).toBe("https://img.pddpic.com/real.jpeg");
    expect(result.data.title).toBe("拼多多评价分享 (商品ID: 100, 评价ID: 7)");
    expect(result.data.images).toEqual(["https://img.pddpic.com/real.jpeg"]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("ps 短链 → 307 落地页提取实物原图", async () => {
    const landing = new Response("<html></html>", { status: 200 });
    Object.defineProperty(landing, "url", {
      value:
        "https://mobile.yangkeduo.com/mall_quality_assurance.html?goods_id=55&_oak_share_url=https%3A%2F%2Fimg.pddpic.com%2Fhd.jpg",
    });
    global.fetch = vi.fn().mockResolvedValue(landing);

    const result = await pinduoduo("https://mobile.yangkeduo.com/goods.html?ps=6K2Mc4rjNT");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img.pddpic.com/hd.jpg");
    expect(result.data.title).toBe("拼多多商品 (商品ID: 55)");
    expect(global.fetch.mock.calls[0][0]).toContain("goods.html?ps=");
  });

  it("多多视频：配置 PINDUODUO_COOKIE → weak/list/get 原画视频", async () => {
    process.env.PINDUODUO_COOKIE = "PDDAccessToken=test-token;";
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        result: {
          feeds: [
            {
              data: {
                feedTitle: "好物分享视频",
                h5_auto_play_url: "https://v.pddpic.com/main.mp4",
                cover: "https://img.pddpic.com/c.jpg",
                author_info: { authorName: "多多作者", avatar: "https://img.pddpic.com/av.jpg" },
              },
            },
          ],
        },
      })
    );

    const result = await pinduoduo(
      "https://mobile.yangkeduo.com/fyxmkief.html?feed_id=6960355310530660128"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("好物分享视频");
    expect(result.data.author).toBe("多多作者");
    expect(result.data.avatar).toBe("https://img.pddpic.com/av.jpg");
    expect(result.data.url).toBe("https://v.pddpic.com/main.mp4");
    expect(result.data.cover).toBe("https://img.pddpic.com/c.jpg");
    const [endpoint, init] = global.fetch.mock.calls[0];
    expect(endpoint).toContain("dsp_detail/weak/list/get");
    const payload = JSON.parse(init.body);
    expect(payload.base.ext).toContain("6960355310530660128");
    expect(init.headers.Cookie).toBe("PDDAccessToken=test-token;");
    expect(init.headers["anti-content"]).toBe("");
  });

  it("多多视频：未配置 Cookie → 403", async () => {
    delete process.env.PINDUODUO_COOKIE;
    global.fetch = vi.fn();
    const result = await pinduoduo(
      "https://mobile.yangkeduo.com/fyxmkief.html?feed_id=1"
    );
    expect(result.code).toBe(403);
    expect(result.msg).toContain("PINDUODUO_COOKIE");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("多多视频：Cookie 失效被风控拦截 → 403", async () => {
    process.env.PINDUODUO_COOKIE = "PDDAccessToken=expired";
    global.fetch = vi.fn().mockResolvedValue(new Response("forbidden", { status: 403 }));

    const result = await pinduoduo(
      "https://mobile.yangkeduo.com/fyxmkief.html?feed_id=1"
    );
    expect(result.code).toBe(403);
    expect(result.msg).toContain("风控");
  });

  it("普通商品无 SSR 数据 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response("<script>window.rawData = null;</script>", { status: 200 }));

    const result = await pinduoduo("https://mobile.yangkeduo.com/goods.html?goods_id=88");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("SSR");
  });

  it("非拼多多链接 → 400", async () => {
    const result = await pinduoduo("https://www.goofish.com/item?itemId=1");
    expect(result.code).toBe(400);
  });
});
