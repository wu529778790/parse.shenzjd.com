// @ts-nocheck
import { afterEach, describe, expect, it, vi } from "vitest";
import dewu, {
  extractMetaOgInfo,
  extractMediaList,
  extractNextData,
} from "@/lib/parsers/dewu";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const SHORT_URL = "https://dw4.co/t/A/HmfgCvBiU";
const PAGE_URL =
  "https://m.dewu.com/rn-activity/community-share?trendId=514124663&shareId=1";

// 与生产 __NEXT_DATA__ 同构：props.pageProps.metaOGInfo.data[0].content
function sharePageHtml(content) {
  const payload = {
    props: { pageProps: { metaOGInfo: { data: [{ content }] } } },
  };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    payload
  )}</script></html>`;
}

const VIDEO_CONTENT = {
  title: "开箱第一双 AJ",
  content: "蹲了很久终于到手",
  cover: { url: "https://cover.poizon.com/a.jpg" },
  videoShareUrl: "https://videocdn.poizon.com/fallback.mp4",
  userInfo: { userName: " sneakerhead ", icon: "https://avatar.poizon.com/u.jpg" },
  media: {
    list: [
      { mediaType: "img", url: "https://img.poizon.com/1.jpg" },
      { mediaType: "video", url: "https://videocdn.poizon.com/dw264_720p/v.mp4" },
      { mediaType: "img", url: "https://img.poizon.com/2.jpg" },
    ],
  },
};

function mockRedirectAndPage(html, finalUrl = PAGE_URL) {
  const redirectResp = new Response(null, { status: 302 });
  Object.defineProperty(redirectResp, "url", { value: finalUrl });
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce(redirectResp)
    .mockResolvedValueOnce(new Response(html, { status: 200 }));
}

describe("dewu 解析器", () => {
  it("短链跟随 → __NEXT_DATA__ → 视频内容返回 200（视频优先、图集附带上）", async () => {
    mockRedirectAndPage(sharePageHtml(VIDEO_CONTENT));

    const result = await dewu(SHORT_URL);

    expect(result.code).toBe(200);
    expect(result.data.title).toBe("开箱第一双 AJ");
    expect(result.data.desc).toBe("蹲了很久终于到手");
    expect(result.data.author).toBe("sneakerhead");
    expect(result.data.avatar).toBe("https://avatar.poizon.com/u.jpg");
    expect(result.data.cover).toBe("https://cover.poizon.com/a.jpg");
    expect(result.data.type).toBe("video");
    expect(result.data.url).toBe(
      "https://videocdn.poizon.com/dw264_720p/v.mp4"
    );
    expect(result.data.images).toEqual([
      "https://img.poizon.com/1.jpg",
      "https://img.poizon.com/2.jpg",
    ]);
    // 两跳请求都带移动 UA
    for (const call of global.fetch.mock.calls) {
      expect(call[1].headers["User-Agent"]).toBeTruthy();
    }
  });

  it("无视频时返回图集（type=image，url 指向第一张）", async () => {
    const content = {
      title: "穿搭图集",
      cover: { url: "" },
      userInfo: {},
      media: {
        list: [
          { mediaType: "img", url: "https://img.poizon.com/a.jpg" },
          { mediaType: "img", url: "https://img.poizon.com/b.jpg" },
        ],
      },
    };
    mockRedirectAndPage(sharePageHtml(content));

    const result = await dewu(SHORT_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img.poizon.com/a.jpg");
    expect(result.data.cover).toBe("https://img.poizon.com/a.jpg");
    expect(result.data.images).toHaveLength(2);
  });

  it("视频缺失时降级 content.videoShareUrl", async () => {
    const content = {
      ...VIDEO_CONTENT,
      media: { list: [{ mediaType: "img", url: "https://img.poizon.com/1.jpg" }] },
    };
    mockRedirectAndPage(sharePageHtml(content));

    const result = await dewu(SHORT_URL);

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://videocdn.poizon.com/fallback.mp4");
  });

  it("页面无 metaOGInfo 数据 → 404 明确失败", async () => {
    mockRedirectAndPage("<html><body>404</body></html>");

    const result = await dewu(SHORT_URL);

    expect(result.code).toBe(404);
    expect(result.msg).toContain("未在得物分享页中找到内容数据");
  });

  it("媒体列表为空 → 404 明确失败", async () => {
    mockRedirectAndPage(
      sharePageHtml({ title: "空内容", media: { list: [] } })
    );

    const result = await dewu(SHORT_URL);

    expect(result.code).toBe(404);
  });

  it("非 http 链接直接拒绝", async () => {
    const result = await dewu("dw4.co/t/A/xxx");
    expect(result.code).toBe(400);
  });
});

describe("dewu 纯函数", () => {
  it("extractNextData 对损坏 JSON 返回 null", () => {
    expect(extractNextData('<script id="__NEXT_DATA__">{broken</script>')).toBeNull();
    expect(extractNextData("<html></html>")).toBeNull();
  });

  it("extractMetaOgInfo 对缺层结构返回 null", () => {
    expect(extractMetaOgInfo({ props: { pageProps: {} } })).toBeNull();
    expect(extractMetaOgInfo(null)).toBeNull();
  });

  it("extractMediaList 忽略无 url 的条目", () => {
    const { videoUrl, images } = extractMediaList({
      media: {
        list: [
          { mediaType: "video" },
          { mediaType: "img", url: "https://img.poizon.com/x.jpg" },
        ],
      },
    });
    expect(videoUrl).toBe("");
    expect(images).toEqual(["https://img.poizon.com/x.jpg"]);
  });
});
