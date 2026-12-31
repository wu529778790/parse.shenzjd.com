import { afterEach, describe, expect, it, vi } from "vitest";
import soul, {
  normalizeSoulUrl,
  extractSoulParams,
  collectAttachments,
} from "@/lib/parsers/soul";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

const SOUL_LINK =
  "https://w13.soulsmile.cn/activity/#/web/topic/detail?postIdEcpt=djB4RGY&sign=abc&signVersion=1";

describe("soul 纯函数", () => {
  it("normalizeSoulUrl 处理转义与协议相对地址", () => {
    expect(normalizeSoulUrl("https:\/\/img.soulapp.cn\/a.jpg")).toBe(
      "https://img.soulapp.cn/a.jpg"
    );
    expect(normalizeSoulUrl("//cdn.soulapp.cn/v.mp4")).toBe("https://cdn.soulapp.cn/v.mp4");
    expect(normalizeSoulUrl("")).toBe("");
  });

  it("extractSoulParams 支持 hash 片段与查询串参数", () => {
    expect(extractSoulParams(SOUL_LINK)).toEqual({
      postIdEcpt: "djB4RGY",
      sign: "abc",
      signVersion: "1",
    });
    // 参数在查询串而非 hash
    expect(
      extractSoulParams("https://w13.soulsmile.cn/?postIdEcpt=x&sign=y&signVersion=2")
    ).toEqual({ postIdEcpt: "x", sign: "y", signVersion: "2" });
    expect(extractSoulParams("https://w13.soulsmile.cn/activity/#/web/topic/detail")).toBeNull();
    expect(extractSoulParams("https://www.douyin.com/video/1")).toBeNull();
  });

  it("collectAttachments 拆分视频 / 图集 / 音频", () => {
    const media = collectAttachments({
      attachments: [
        {
          type: "VIDEO",
          fileUrl: "https:\/\/v.soulapp.cn\/a.mp4",
          videoCoverUrl: "https://v.soulapp.cn/cover.jpg",
        },
        { type: "IMAGE", fileUrl: "https://img.soulapp.cn/1.jpg" },
        { type: "PIC", imageUrl: "https://img.soulapp.cn/2.jpg" },
        { type: "AUDIO", fileUrl: "https://v.soulapp.cn/s.mp3" },
      ],
    });
    expect(media).toEqual({
      videoUrl: "https://v.soulapp.cn/a.mp4",
      videoCover: "https://v.soulapp.cn/cover.jpg",
      audioUrl: "https://v.soulapp.cn/s.mp3",
      images: ["https://img.soulapp.cn/1.jpg", "https://img.soulapp.cn/2.jpg"],
    });
    // ext JSON 内的封面兜底
    const viaExt = collectAttachments({
      attachments: [{ type: "VIDEO", fileUrl: "https://v/b.mp4", ext: '{"videoCoverUrl":"https://v/c.jpg"}' }],
    });
    expect(viaExt.videoCover).toBe("https://v/c.jpg");
    expect(collectAttachments({ attachments: [] }).videoUrl).toBe("");
  });
});

describe("soul 解析器", () => {
  it("话题分享 → 帖子详情 + 用户信息 → 无水印视频", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        apiResponse({
          success: true,
          data: {
            post: {
              title: "深夜随想",
              content: "记录一下今天的瞬间",
              authorIdEcpt: "enc-author-1",
              attachments: [
                {
                  type: "VIDEO",
                  fileUrl: "https://v.soulapp.cn/post.mp4",
                  videoCoverUrl: "https://v.soulapp.cn/post.jpg",
                },
              ],
            },
          },
        })
      )
      .mockResolvedValueOnce(
        apiResponse({
          success: true,
          data: { nickName: "星球居民", headImgurl: "https://img.soulapp.cn/av.jpg" },
        })
      );

    const result = await soul(SOUL_LINK);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("深夜随想");
    expect(result.data.desc).toBe("记录一下今天的瞬间");
    expect(result.data.author).toBe("星球居民");
    expect(result.data.avatar).toBe("https://img.soulapp.cn/av.jpg");
    expect(result.data.url).toBe("https://v.soulapp.cn/post.mp4");
    expect(result.data.cover).toBe("https://v.soulapp.cn/post.jpg");
    const [detailUrl] = global.fetch.mock.calls[0];
    expect(detailUrl).toContain("/html/v3/post/detail");
    expect(detailUrl).toContain("postIdEcpt=djB4RGY");
    expect(global.fetch.mock.calls[1][0]).toContain("/html/v2/user/info");
  });

  it("图文瞬间 → 图集", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      apiResponse({
        success: true,
        data: {
          post: {
            content: "今天的晚霞",
            attachments: [
              { type: "IMAGE", fileUrl: "https://img.soulapp.cn/1.jpg" },
              { type: "IMAGE", fileUrl: "https://img.soulapp.cn/2.jpg" },
            ],
          },
        },
      })
    );

    const result = await soul(SOUL_LINK);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.title).toBe("今天的晚霞");
    expect(result.data.url).toBe("https://img.soulapp.cn/1.jpg");
    expect(result.data.images).toHaveLength(2);
  });

  it("帖子不存在 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(apiResponse({ success: false, data: {} }));
    const result = await soul(SOUL_LINK);
    expect(result.code).toBe(404);
    expect(result.msg).toContain("不存在");
  });

  it("瞬间无媒体 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        apiResponse({ success: true, data: { post: { content: "纯文字瞬间", attachments: [] } } })
      );
    const result = await soul(SOUL_LINK);
    expect(result.code).toBe(404);
  });

  it("缺少 postIdEcpt 等参数 → 400", async () => {
    global.fetch = vi.fn();
    const result = await soul("https://w13.soulsmile.cn/activity/#/web/topic/detail");
    expect(result.code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("非 Soul 链接 → 400", async () => {
    const result = await soul("https://v.douyin.com/abc/");
    expect(result.code).toBe(400);
  });
});
