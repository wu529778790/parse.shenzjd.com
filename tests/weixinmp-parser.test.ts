import { afterEach, describe, expect, it, vi } from "vitest";
import weixinmp, {
  decodeHtmlEntities,
  extractTransInfoArrays,
  extractVideoUrls,
  extractVoiceUrl,
  pickBestTrans,
} from "@/lib/parsers/weixinmp";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const SHARE_URL =
  "https://mp.weixin.qq.com/s?__biz=MzA5Xw==&mid=100&idx=1&sn=abc&t=pages/video_detail_new&vid=vid1";

function articleHtml({ title = "这个视频太炸了", videos = [], extra = "" } = {}) {
  const videoBlocks = videos
    .map(
      (qualities) => `
    <div class="video">
    <script>var video_page_info = { "mp_video_trans_info": ${JSON.stringify(
      qualities
    )} };</script>
    </div>`
    )
    .join("\n");
  return `<!doctype html>
<html><head><title>${title}</title></head>
<body>
<script>
var msg_title = '这个视频太炸了';
var nickname = '科技早报';
var user_name = 'gh_1234567890ab';
var round_head_img = 'https://wx.qlogo.cn/head.jpg';
var msg_cdn_url = 'https://mmbiz.qpic.cn/cover/640?wx_fmt=jpeg';
var msg_desc = '今日份分享';
</script>
${videoBlocks}
<img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/pic1/640?wx_fmt=jpeg">
<img src="https://mmbiz.qpic.cn/mmbiz_png/pic2/300?wx_fmt=png">
<img src="https://mmbiz.qpic.cn/mmbiz_svg/emoji/0?wx_fmt=svg">
<img data-src="https://mmbiz.qpic.cn/mmbiz_gif/pic3/640?wx_fmt=gif">
<mpvoice voice_encode_fileid="wxv_abc123456789" name="语音播报"></mpvoice>
${extra}
</body></html>`;
}

function mockPage(html) {
  global.fetch = vi.fn().mockResolvedValue(new Response(html, { status: 200 }));
}

// 与生产同构的多档转码：file_id 分组 + 清晰度档位/分辨率/文件大小
const VIDEO_A = [
  { file_id: "fa", url: "https://mpvideo.qpic.cn/a-480.mp4", video_quality_level: 10, width: 480, height: 852, filesize: 1000 },
  { file_id: "fa", url: "https://mpvideo.qpic.cn/a-1080.mp4", video_quality_level: 40, width: 1080, height: 1920, filesize: 9000 },
  { file_id: "fa", url: "https://mpvideo.qpic.cn/a-720.mp4", video_quality_level: 20, width: 720, height: 1280, filesize: 4000 },
];
const VIDEO_B = [
  { file_id: "fb", url: "https://mpvideo.qpic.cn/b-720.mp4", video_quality_level: 20, width: 720, height: 1280, filesize: 4000 },
];

describe("weixinmp 解析器", () => {
  it("文章页 → 内嵌视频按清晰度择优 + 无损图集 + 音频", async () => {
    mockPage(articleHtml({ videos: [VIDEO_A, VIDEO_B] }));

    const result = await weixinmp(SHARE_URL);

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("这个视频太炸了");
    expect(result.data.author).toBe("科技早报");
    expect(result.data.authorId).toBe("gh_1234567890ab");
    expect(result.data.avatar).toBe("https://wx.qlogo.cn/head.jpg");
    // 主视频取 1080P 档（video_quality_level 最大）
    expect(result.data.url).toBe("https://mpvideo.qpic.cn/a-1080.mp4");
    // 多视频聚合为 videos 列表
    expect(result.data.videos).toHaveLength(2);
    expect(result.data.videos[1].url).toBe("https://mpvideo.qpic.cn/b-720.mp4");
    // 图集无损升级（/640?、/300? → /0?）且过滤 svg 表情
    expect(result.data.images).toEqual([
      "https://mmbiz.qpic.cn/mmbiz_jpg/pic1/0?wx_fmt=jpeg",
      "https://mmbiz.qpic.cn/mmbiz_png/pic2/0?wx_fmt=png",
      "https://mmbiz.qpic.cn/mmbiz_gif/pic3/0?wx_fmt=gif",
    ]);
    expect(result.data.cover).toBe("https://mmbiz.qpic.cn/cover/640?wx_fmt=jpeg");
  });

  it("纯图文文章 → type=image，url 指向首图", async () => {
    mockPage(articleHtml());
    const result = await weixinmp(SHARE_URL);
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe(
      "https://mmbiz.qpic.cn/mmbiz_jpg/pic1/0?wx_fmt=jpeg"
    );
    expect(result.data.audioUrl).toBe(
      "https://res.wx.qq.com/voice/getvoice?mediaid=wxv_abc123456789"
    );
  });

  it("音频落地页（voice_id 参数）→ type=music", async () => {
    // audio_detail 页：无 mpvoice 标签、无插图，voice_id 走 URL 参数
    mockPage(
      "<html><script>var msg_title = '语音消息';</script></html>"
    );
    const result = await weixinmp(
      "https://mp.weixin.qq.com/s?__biz=x&voice_id=wxv_voice_999"
    );
    expect(result.code).toBe(200);
    expect(result.data.type).toBe("music");
    expect(result.data.url).toBe(
      "https://res.wx.qq.com/voice/getvoice?mediaid=wxv_voice_999"
    );
  });

  it("环境异常验证页 → 429 明确提示", async () => {
    mockPage("<html>环境异常，完成验证后即可继续访问</html>");
    const result = await weixinmp(SHARE_URL);
    expect(result.code).toBe(429);
    expect(result.msg).toContain("环境安全验证");
  });

  it("已删除/违规内容 → 404 终态", async () => {
    mockPage("<html>该内容已被发布者删除</html>");
    const result = await weixinmp(SHARE_URL);
    expect(result.code).toBe(404);
  });

  it("无媒体的页面 → 404 明确失败", async () => {
    mockPage("<html><body>空页面</body></html>");
    const result = await weixinmp(SHARE_URL);
    expect(result.code).toBe(404);
  });

  it("非公众号链接直接拒绝", async () => {
    const result = await weixinmp("https://example.com/s/abc");
    expect(result.code).toBe(400);
  });
});

describe("weixinmp 纯函数", () => {
  it("decodeHtmlEntities 解码命名与数字实体", () => {
    expect(decodeHtmlEntities("A&amp;B&#39;C&#x4e2d;")).toBe("A&B'C中");
  });

  it("extractTransInfoArrays 用括号配对取完整数组（含字符串内括号）", () => {
    const html = `x = { "mp_video_trans_info": [{ "url": "http://a?q=[1]" }] };y = 1;`;
    const arrays = extractTransInfoArrays(html);
    expect(arrays).toHaveLength(1);
    expect(arrays[0][0].url).toBe("http://a?q=[1]");
  });

  it("extractVideoUrls 按 file_id 分组择优", () => {
    const urls = extractVideoUrls(
      `{"mp_video_trans_info": ${JSON.stringify(VIDEO_A)}}, {"mp_video_trans_info": ${JSON.stringify(VIDEO_B)}}`
    );
    expect(urls).toEqual([
      "https://mpvideo.qpic.cn/a-1080.mp4",
      "https://mpvideo.qpic.cn/b-720.mp4",
    ]);
  });

  it("pickBestTrans 对无效条目容错", () => {
    expect(pickBestTrans([{ url: "not-http" }, null])).toBe("");
    expect(
      pickBestTrans([{ url: "https://x.mp4", video_quality_level: 5 }])
    ).toBe("https://x.mp4");
  });

  it("extractVoiceUrl 无 voice_id 时返回空", () => {
    expect(extractVoiceUrl("<html></html>", "https://mp.weixin.qq.com/s/abc")).toBe("");
  });
});
