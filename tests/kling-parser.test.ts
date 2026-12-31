import { afterEach, describe, expect, it, vi } from "vitest";
import kling, {
  extractCreative,
  extractCoverUrl,
  extractTitle,
  extractVideoUrl,
  resourceUrl,
} from "@/lib/parsers/kling";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("kling 纯函数", () => {
  it("extractCreative 兼容 creative_id / work_id / 纯数字 ID / 非法输入", () => {
    expect(
      extractCreative(
        "https://klingai-share.kuaishou.com/h5-app/share?work_id=305387532165182&creative_type=WORK"
      )
    ).toEqual({ creativeId: "305387532165182", creativeType: "WORK" });
    expect(
      extractCreative(
        "https://www.klingai.com/h5-app/share?creative_id=330343107251090"
      )
    ).toEqual({ creativeId: "330343107251090", creativeType: "WORK" });
    expect(extractCreative("305387532165182")).toEqual({
      creativeId: "305387532165182",
      creativeType: "WORK",
    });
    // 无作品 ID 时只回填默认类型（与 Python 版行为一致）
    expect(extractCreative("https://klingai.com/share")).toEqual({
      creativeId: "",
      creativeType: "WORK",
    });
    expect(extractCreative("not a url")).toEqual({
      creativeId: "",
      creativeType: "",
    });
    expect(extractCreative("")).toEqual({ creativeId: "", creativeType: "" });
  });

  it("resourceUrl 解包并还原被转义的斜杠", () => {
    expect(resourceUrl({ resource: "https://cdn\\/v.mp4" })).toBe(
      "https://cdn/v.mp4"
    );
    expect(resourceUrl({ resource: "" })).toBe("");
    expect(resourceUrl(null)).toBe("");
    expect(resourceUrl("https://x/v.mp4")).toBe("");
  });

  it("extractVideoUrl 依次兜底 playUrl → resource → works[0]", () => {
    expect(extractVideoUrl({ playUrl: "https://cdn/a.mp4" })).toBe(
      "https://cdn/a.mp4"
    );
    expect(extractVideoUrl({ resource: { resource: "https://cdn/b.mp4" } })).toBe(
      "https://cdn/b.mp4"
    );
    expect(
      extractVideoUrl({ works: [{ resource: { resource: "https://cdn/c.mp4" } }] })
    ).toBe("https://cdn/c.mp4");
    expect(extractVideoUrl({})).toBe("");
    expect(extractVideoUrl(null)).toBe("");
  });

  it("extractCoverUrl 兜底 cover → firstFrame → works[0]", () => {
    expect(extractCoverUrl({ cover: { resource: "https://cdn/c.jpg" } })).toBe(
      "https://cdn/c.jpg"
    );
    expect(extractCoverUrl({ firstFrame: { resource: "https://cdn/f.jpg" } })).toBe(
      "https://cdn/f.jpg"
    );
    expect(
      extractCoverUrl({
        works: [{ resource: { coverUrl: { resource: "https://cdn/w.jpg" } } }],
      })
    ).toBe("https://cdn/w.jpg");
    expect(extractCoverUrl({})).toBe("");
  });

  it("extractTitle 兜底 introduction → prompt → title → 固定文案", () => {
    expect(extractTitle({ introduction: "一只赛博猫" })).toBe("一只赛博猫");
    expect(extractTitle({ prompt: "a cyber cat" })).toBe("a cyber cat");
    expect(extractTitle({ title: "作品" })).toBe("作品");
    expect(extractTitle({})).toBe("可灵AI 作品");
    expect(extractTitle(null)).toBe("可灵AI 作品");
  });
});

describe("kling 解析器", () => {
  it("data.playUrl 直出 → 200 视频结果，请求带移动 UA 与 Referer", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        status: 200,
        result: 1,
        data: {
          playUrl: "https://homevideo.kuaishou.com/v.mp4",
          cover: { resource: "https://cdn.kuaishou.com/cover.jpg" },
          introduction: "海边的日落",
          userProfile: {
            userName: "kling作者",
            avatar: { resource: "https://cdn.kuaishou.com/a.jpg" },
          },
        },
      })
    );

    const result = await kling(
      "https://klingai-share.kuaishou.com/h5-app/share?work_id=305387532165182&creative_type=WORK"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("海边的日落");
    expect(result.data.author).toBe("kling作者");
    expect(result.data.avatar).toBe("https://cdn.kuaishou.com/a.jpg");
    expect(result.data.cover).toBe("https://cdn.kuaishou.com/cover.jpg");
    expect(result.data.url).toBe("https://homevideo.kuaishou.com/v.mp4");

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain("creatives/query?");
    expect(url).toContain("creativeId=305387532165182");
    expect(url).toContain("creativeType=WORK");
    expect(init.headers["User-Agent"]).toMatch(/iPhone|Android|Mobile/i);
    expect(init.headers.Referer).toBe("https://klingai-share.kuaishou.com/");
  });

  it("works[0].resource 兜底取视频直链", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        status: 200,
        result: 1,
        data: {
          works: [{ resource: { resource: "https://cdn.kuaishou.com/w.mp4" } }],
        },
      })
    );

    const result = await kling(
      "https://www.klingai.com/h5-app/share?creative_id=330343107251090"
    );

    expect(result.code).toBe(200);
    expect(result.data.url).toBe("https://cdn.kuaishou.com/w.mp4");
  });

  it("无法提取作品 ID → 400", async () => {
    const result = await kling("https://klingai.com/h5-app/share");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("作品 ID");
    expect(global.fetch).toBe(originalFetch);
  });

  it("接口返回业务错误（status/result 不符）→ 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ status: 40400, result: 0 }));

    const result = await kling("https://klingai.com/h5-app/share?work_id=1");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("不存在或已下架");
  });

  it("接口返回正常但无视频直链 → 404", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({ status: 200, result: 1, data: { introduction: "空作品" } })
    );

    const result = await kling("https://klingai.com/h5-app/share?work_id=2");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的视频");
  });

  it("网络异常 → 400 带异常信息", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("boom"));

    const result = await kling("https://klingai.com/h5-app/share?work_id=3");
    expect(result.code).toBe(400);
    expect(result.msg).toContain("boom");
  });
});
