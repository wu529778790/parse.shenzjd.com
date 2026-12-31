/**
 * 松果时刻（songguo / pineconemoment）AI 故事作品解析（纯函数模块，无 HTTP 边界）
 * 由 /api/songguo 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie、免登录态）：
 * 1. 分享短链 https://m.pineconemoment.com/o/{短码} → 302 跟随到
 *    故事分享页 /h5/share/story/{作品ID}?item_id=...&item_type=...&sharer_id=...；
 * 2. 复用分享页自身使用的公开详情接口
 *    GET https://m.pineconemoment.com/share/item/detail，
 *    参数从分享页 URL 提取：item_id / story_id（或 /story/{id} 路径段）、
 *    item_type / story_type（缺省 1），透传 sharer_id、author_id、channel、
 *    version、style_id、share_id 等分享参数；
 * 3. 响应 data.story（互动漫画为 data.interactive_comic）内含标题、
 *    creator/sharer 作者信息、images 每页媒体（url 原图、video_url 无水印 MP4、
 *    video_cover_url 页面封面）、cover_uri 整体封面、dubbing.h5_audio.audio_url
 *    合成配音音频；
 * 4. 择优：有 video_url 走视频（多页逐条给出），否则走图片图集，
 *    只有配音音频时按音乐返回。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const API_URL = "https://m.pineconemoment.com/share/item/detail";
const UA_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Referer: "https://m.pineconemoment.com/",
};

/** 透传到详情接口的分享参数白名单 */
const PASSTHROUGH_PARAMS = [
  "sharer_id",
  "author_id",
  "channel",
  "version",
  "style_id",
  "share_id",
];

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);

/**
 * 从分享页 URL 提取详情接口参数（纯函数，供单测）。
 * 取不到作品 ID 返回 null。
 */
export function buildDetailParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  const query = parsed.searchParams;
  const pathParts = parsed.pathname.split("/").filter(Boolean);

  let itemId = query.get("item_id") || query.get("story_id") || "";
  if (!itemId && pathParts.length >= 2 && pathParts[pathParts.length - 2] === "story") {
    itemId = pathParts[pathParts.length - 1];
  }
  if (!itemId) return null;

  const params = {
    item_id: itemId,
    item_type: query.get("item_type") || query.get("story_type") || "1",
  };
  for (const key of PASSTHROUGH_PARAMS) {
    const value = query.get(key);
    if (value) params[key] = value;
  }
  return params;
}

/** 校验详情接口响应并取出作品对象（story 或 interactive_comic） */
export function extractStory(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.code !== 0 && payload.code !== 200) return null;
  const data = payload.data || {};
  const story =
    data.story && typeof data.story === "object"
      ? data.story
      : data.interactive_comic && typeof data.interactive_comic === "object"
        ? data.interactive_comic
        : null;
  return story;
}

/**
 * 从作品对象抽取标准化媒体信息（纯函数，供单测）：
 * 每页 images[].video_url 去重保序为视频列表，url 为原图列表；
 * 封面优先第一页 video_cover_url，其次原图，再兜底 cover_uri。
 */
export function extractMedia(story) {
  const images = Array.isArray(story?.images) ? story.images : [];
  const imageList = [];
  const videoList = [];
  for (const item of images) {
    if (!item || typeof item !== "object") continue;
    if (isHttpUrl(item.url)) imageList.push(item.url);
    if (isHttpUrl(item.video_url) && !videoList.includes(item.video_url)) {
      videoList.push(item.video_url);
    }
  }
  const first = images.find((item) => item && typeof item === "object") || {};
  const creator = story?.creator || story?.sharer || {};
  return {
    title: typeof story?.title === "string" ? story.title : "",
    author: typeof creator.nickname === "string" ? creator.nickname : "",
    avatar: isHttpUrl(creator.avatar) ? creator.avatar : "",
    cover: isHttpUrl(first.video_cover_url)
      ? first.video_cover_url
      : isHttpUrl(first.url)
        ? first.url
        : isHttpUrl(story?.cover_uri)
          ? story.cover_uri
          : "",
    images: imageList,
    videos: videoList,
    audioUrl: isHttpUrl(story?.dubbing?.h5_audio?.audio_url)
      ? story.dubbing.h5_audio.audio_url
      : "",
  };
}

async function songguoParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)pineconemoment\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要松果时刻分享链接" };
  }

  // 短链 /o/{code} 302 跟随到故事分享页，参数在最终 URL 上
  let pageUrl = shareUrl;
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (res.ok && res.url) pageUrl = res.url;
  } catch {
    return { code: 400, msg: "松果时刻分享页请求异常，请稍后重试" };
  }

  const params = buildDetailParams(pageUrl);
  if (!params?.item_id) {
    return { code: 400, msg: "无法识别松果时刻作品 ID（请从 App 重新复制分享链接）" };
  }

  let payload;
  try {
    const res = await fetch(`${API_URL}?${new URLSearchParams(params)}`, {
      headers: UA_HEADERS,
    });
    if (!res.ok) {
      return { code: 400, msg: `松果时刻详情接口请求失败（HTTP ${res.status}）` };
    }
    payload = await res.json();
  } catch (e) {
    return { code: 400, msg: `松果时刻详情接口请求异常：${e.message}` };
  }

  const story = extractStory(payload);
  if (!story) {
    return { code: 404, msg: "松果时刻作品不存在或已删除" };
  }

  const media = extractMedia(story);
  if (media.videos.length === 0 && media.images.length === 0 && !media.audioUrl) {
    return { code: 404, msg: "松果时刻作品中未找到可下载的媒体" };
  }

  // 择优：多页视频 > 图集 > 纯配音音频
  if (media.videos.length > 0) {
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: media.title || "松果时刻作品",
        author: media.author,
        avatar: media.avatar,
        cover: media.cover || media.images[0] || "",
        type: "video",
        url: media.videos[0],
        videos: media.videos.map((url, i) => ({
          url,
          title: i === 0 ? undefined : `第 ${i + 1} 页`,
        })),
        images: media.images.length > 0 ? media.images : undefined,
        audioUrl: media.audioUrl || undefined,
      },
    };
  }

  if (media.images.length > 0) {
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: media.title || "松果时刻作品",
        author: media.author,
        avatar: media.avatar,
        cover: media.cover || media.images[0],
        type: "image",
        url: media.images[0],
        images: media.images,
        audioUrl: media.audioUrl || undefined,
      },
    };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: media.title || "松果时刻作品",
      author: media.author,
      avatar: media.avatar,
      cover: media.cover,
      type: "music",
      url: media.audioUrl,
      audioUrl: media.audioUrl,
    },
  };
}

export default songguoParse;
