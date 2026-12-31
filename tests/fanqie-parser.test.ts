import { afterEach, describe, expect, it, vi } from "vitest";
import fanqie, {
  cleanUrl,
  extractIds,
  extractSeriesData,
  extractWebFallback,
  PREVIEW_MARK,
} from "@/lib/parsers/fanqie";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

/** 短链 302 跟随：200 Response + 重写 res.url（不要造 302，res.ok 会为 false） */
function pageResponse(html, finalUrl) {
  const res = new Response(html, { status: 200 });
  if (finalUrl) Object.defineProperty(res, "url", { value: finalUrl });
  return res;
}

const LANDING_URL =
  "https://www.iesugc.com/ug/pages/video-animation-share?video_series_id=7123456789&share_toast_vid=7123456790";
const LANDING_URL_NO_VID =
  "https://www.iesugc.com/ug/pages/video-animation-share?video_series_id=7123456789";

function landingHtml(seriesData: Record<string, unknown>) {
  return `<html><script>window._ROUTER_DATA = ${JSON.stringify({
    loaderData: {
      "video-animation-share_page": { pageData: { series_data: seriesData } },
    },
  })};</script></html>`;
}

function detailHtml() {
  return `<html>{"series_name":"北京往事","series_cover":"https:\\/\\/p3-sign.bdxh.com\\/cover.jpg","vid_list":["v1_abcdefgh12345678","v2_ijklmnoprstuvwxyz90"]}</html>`;
}

describe("fanqie 纯函数", () => {
  it("cleanUrl 反转义 JSON 转义与 HTML 实体", () => {
    expect(cleanUrl("https:\\/\\/a.com\\/v.mp4\\u002F?x=1\\u0026y=2")).toBe(
      "https://a.com/v.mp4/?x=1&y=2"
    );
    expect(cleanUrl("https://a.com/v.mp4&amp;p=1")).toBe("https://a.com/v.mp4&p=1");
    expect(cleanUrl("")).toBe("");
  });

  it("PREVIEW_MARK 识别试看链接", () => {
    expect(PREVIEW_MARK.test("https://v.mp4?start=0&end=30")).toBe(true);
    expect(PREVIEW_MARK.test("https://v.mp4?end=90")).toBe(true);
    expect(PREVIEW_MARK.test("https://v.mp4?start=0")).toBe(false);
  });

  it("extractIds：查询串、/player 路径、schemeParams、used_chapter_id", () => {
    expect(
      extractIds("https://x.com/p?video_series_id=7123456789&vid=7123456790")
    ).toEqual({ seriesId: "7123456789", chapterId: "7123456790" });
    expect(extractIds("https://hongguoduanju.com/player/7123456789/7123456790")).toEqual({
      seriesId: "7123456789",
      chapterId: "7123456790",
    });
    expect(
      extractIds(
        "https://x.com/p?report_params=" +
          encodeURIComponent(JSON.stringify({ content_id: "7123456790" }))
      )
    ).toEqual({ seriesId: "", chapterId: "7123456790" });
    expect(
      extractIds(
        "",
        `"schemeParams":{"video_id":"7123456789"},"used_chapter_id":7123456790`
      )
    ).toEqual({ seriesId: "7123456789", chapterId: "7123456790" });
    expect(extractIds("https://x.com/p")).toEqual({ seriesId: "", chapterId: "" });
  });

  it("extractSeriesData：_ROUTER_DATA 结构化提取", () => {
    const data = extractSeriesData(landingHtml({ title: "剧名", play_url: "https://v/1.mp4" }));
    expect(data).toEqual({ title: "剧名", play_url: "https://v/1.mp4" });
    expect(extractSeriesData("<html></html>")).toBeNull();
  });

  it("extractWebFallback：剧名/封面/vid_list 令牌；无 vid_list 兜底全文", () => {
    expect(extractWebFallback(detailHtml())).toEqual({
      title: "北京往事",
      cover: "https://p3-sign.bdxh.com/cover.jpg",
      tokens: ["v1_abcdefgh12345678", "v2_ijklmnoprstuvwxyz90"],
    });
    expect(
      extractWebFallback(`<html>"series_name":"旧版" v1_fallbacktoken00000</html>`)
    ).toEqual({
      title: "旧版",
      cover: "",
      tokens: ["v1_fallbacktoken00000"],
    });
    expect(extractWebFallback("<html></html>")).toEqual({
      title: "",
      cover: "",
      tokens: [],
    });
  });
});

describe("fanqie 解析器", () => {
  it("落地页 series_data.play_url 完整直链 → 直接返回", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        pageResponse(
          landingHtml({ title: "北京往事", play_url: "https://v.qznovelvod.com/1.mp4?start=0" }),
          LANDING_URL
        )
      );

    const result = await fanqie("https://novelquickapp.com/s/CjmIWyUZWHw/");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("北京往事");
    expect(result.data.url).toBe("https://v.qznovelvod.com/1.mp4?start=0");
    expect(result.data.desc).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("30 秒试看 + 未带分集 id → 官网公开兜底置换完整直链", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        pageResponse(
          landingHtml({
            title: "",
            play_url: "https://v.qznovelvod.com/1.mp4?start=0&end=30&sign=abc",
          }),
          LANDING_URL_NO_VID
        )
      )
      .mockResolvedValueOnce(pageResponse(detailHtml()))
      .mockResolvedValueOnce(
        apiResponse({ data: { main_url: "https://v.qznovelvod.com/full.mp4?sign=xyz" } })
      );

    const result = await fanqie("https://novelquickapp.com/s/CjmIWyUZWHw/");

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("北京往事");
    expect(result.data.cover).toBe("https://p3-sign.bdxh.com/cover.jpg");
    expect(result.data.url).toBe("https://v.qznovelvod.com/full.mp4?sign=xyz");
    // 第二跳官网详情页，第三跳公开兜底播放接口
    expect(global.fetch.mock.calls[1][0]).toContain(
      "https://hongguoduanju.com/detail?series_id=7123456789"
    );
    expect(global.fetch.mock.calls[2][0]).toContain(
      "https://hongguoduanju.com/api/video/protected/fallback-play-info"
    );
    expect(JSON.parse(global.fetch.mock.calls[2][1].body)).toEqual({
      item_id: "v1_abcdefgh12345678",
    });
  });

  it("30 秒试看 + 带分集 id → 不置换地址（严禁跨集错配），沿用试看链接", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        pageResponse(
          landingHtml({ title: "", play_url: "https://v.mp4?start=0&end=30" }),
          LANDING_URL
        )
      )
      .mockResolvedValueOnce(pageResponse(detailHtml()));

    const result = await fanqie("https://novelquickapp.com/s/CjmIWyUZWHw/");

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://v.mp4?start=0&end=30");
    expect(result.data.title).toBe("北京往事");
    expect(result.data.desc).toContain("试看");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("ld+json contentUrl 兜底 + og:image 封面", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      pageResponse(
        `<html><meta property="og:image" content="https://p/cover.jpg"><script>
          var ld = {"contentUrl":"https:\\/\\/v.qznovelvod.com\\/ld.mp4"};
        </script></html>`,
        LANDING_URL
      )
    );

    const result = await fanqie("https://changdunovel.com/t/byybBzZfKbg/");
    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://v.qznovelvod.com/ld.mp4");
    expect(result.data.cover).toBe("https://p/cover.jpg");
  });

  it("无播放地址且官网兜底失败 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(pageResponse("<html></html>", LANDING_URL))
      .mockResolvedValueOnce(new Response("", { status: 500 }));

    const result = await fanqie("https://novelquickapp.com/s/CjmIWyUZWHw/");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("播放地址");
  });

  it("非番茄/红果链接直接拒绝", async () => {
    expect((await fanqie("https://example.com/s/abc")).code).toBe(400);
    expect((await fanqie("not-a-url")).code).toBe(400);
    expect(global.fetch).toBe(originalFetch);
  });

  it("落地页请求失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response("", { status: 403 }));
    const result = await fanqie("https://novelquickapp.com/s/CjmIWyUZWHw/");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("HTTP 403");
  });
});
