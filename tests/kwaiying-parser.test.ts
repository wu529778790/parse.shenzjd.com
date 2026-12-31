import { afterEach, describe, expect, it, vi } from "vitest";
import kwaiying, {
  generateKwaiyingSign,
  extractKwaiyingTemplateId,
  pickKwaiyingResource,
} from "@/lib/parsers/kwaiying";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("kwaiying 纯函数", () => {
  it("generateKwaiyingSign 与 Python 参考实现固定向量一致", () => {
    // ucmao/media-parser Python 实现对 (1700000000000, 123456789012) 的输出
    expect(generateKwaiyingSign(1700000000000, 123456789012)).toEqual({
      timestamp: 1700000000000,
      nonce: 123456789012,
      sign: "19655b4033397b24f60ca6a0ed4742be",
    });
    // 同参确定性
    expect(generateKwaiyingSign(1700000000000, 123456789012).sign).toBe(
      generateKwaiyingSign(1700000000000, 123456789012).sign
    );
  });

  it("extractKwaiyingTemplateId 从 Query 与正则兜底提取", () => {
    expect(
      extractKwaiyingTemplateId(
        "https://share.kwaiying.com/share/template/index.html?id=8467216&userId=702561542395651960"
      )
    ).toBe("8467216");
    expect(
      extractKwaiyingTemplateId("https://share.kwaiying.com/x?templateId=8888")
    ).toBe("8888");
    // Query 无 id 时正则兜底
    expect(extractKwaiyingTemplateId("https://share.kwaiying.com/s?foo=1")).toBe("");
    expect(extractKwaiyingTemplateId("bad-url")).toBe("");
  });

  it("pickKwaiyingResource 汇总视频/封面/作者/音频", () => {
    const media = pickKwaiyingResource({
      videoUrl: "https://v/tpl.mp4",
      name: "模板名",
      templateBean: { description: "模板文案", coverUrl: "https://p/cover.jpg" },
      user: { nickName: "快影作者", userId: 123, iconUrlList: ["https://p/u.jpg"] },
      music: { url: "https://m/bgm.mp3" },
    });
    expect(media).toEqual({
      videoUrl: "https://v/tpl.mp4",
      title: "模板名",
      desc: "模板文案",
      cover: "https://p/cover.jpg",
      author: "快影作者",
      avatar: "https://p/u.jpg",
      audioUrl: "https://m/bgm.mp3",
    });
    // name 缺失时降级 templateBean.description；music.playUrl 兜底
    const fallback = pickKwaiyingResource({
      templateBean: { description: "文案", coverWebPUrl: "https://p/webp" },
      user: { nickName: "作者B", iconUrlList: [] },
      music: { playUrl: "https://m/bgm2.mp3" },
    });
    expect(fallback.title).toBe("文案");
    expect(fallback.cover).toBe("https://p/webp");
    expect(fallback.avatar).toBe("");
    expect(fallback.audioUrl).toBe("https://m/bgm2.mp3");
    expect(pickKwaiyingResource(null).videoUrl).toBe("");
  });
});

describe("kwaiying 解析器", () => {
  it("模板分享 → OpenAPI 签名请求 → 无水印视频直链", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        result: 1,
        resource: {
          videoUrl: "https://v/tpl-no-wm.mp4",
          name: "卡点模板",
          templateBean: { description: "一键生成卡点视频", coverUrl: "https://p/cover.jpg" },
          user: { nickName: "快影作者", userId: 70256, iconUrlList: ["https://p/u.jpg"] },
          music: { url: "https://m/bgm.mp3" },
        },
      })
    );

    const result = await kwaiying(
      "https://share.kwaiying.com/share/template/index.html?id=8467216&userId=702561542395651960"
    );

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("卡点模板");
    expect(result.data.desc).toBe("一键生成卡点视频");
    expect(result.data.author).toBe("快影作者");
    expect(result.data.avatar).toBe("https://p/u.jpg");
    expect(result.data.cover).toBe("https://p/cover.jpg");
    expect(result.data.url).toBe("https://v/tpl-no-wm.mp4");
    expect(result.data.audioUrl).toBe("https://m/bgm.mp3");
    // 请求为签名 OpenAPI，query 携带 templateId/timestamp/nonce/sign
    const requestUrl = new URL(global.fetch.mock.calls[0][0]);
    expect(requestUrl.origin + requestUrl.pathname).toBe(
      "https://api.kmovie.gifshow.com/rest/n/kmovie/app/resource/getTemplateById"
    );
    expect(requestUrl.searchParams.get("templateId")).toBe("8467216");
    expect(requestUrl.searchParams.get("sign")).toMatch(/^[0-9a-f]{32}$/);
    expect(requestUrl.searchParams.get("nonce")).toMatch(/^\d{12}$/);
    expect(global.fetch.mock.calls[0][1].headers.Origin).toBe("https://share.kwaiying.com");
    expect(global.fetch.mock.calls[0][1].headers.Referer).toContain("share.kwaiying.com");
  });

  it("result 非 1 → 404 模板不存在", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ result: 0, errorMsg: "not found" }));
    const result = await kwaiying("https://share.kwaiying.com/x?id=404");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("不存在或已下架");
  });

  it("resource 无视频直链 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ result: 1, resource: { name: "空模板" } }));
    const result = await kwaiying("https://share.kwaiying.com/x?id=1");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("未找到可下载的视频");
  });

  it("接口 HTTP 失败 → 400", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(new Response("err", { status: 502 }));
    const result = await kwaiying("https://share.kwaiying.com/x?id=1");
    expect(result.code).toBe(400);
  });

  it("非快影链接 / 非法输入 / 缺模板 ID → 400", async () => {
    expect((await kwaiying("https://www.kuaishou.com/x")).code).toBe(400);
    expect((await kwaiying("not-a-url")).code).toBe(400);
    expect((await kwaiying(123)).code).toBe(400);
    expect((await kwaiying("https://share.kwaiying.com/share/no-id")).code).toBe(400);
  });
});
