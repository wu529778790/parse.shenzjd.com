/**
 * 网易 LOFTER（乐乎）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/lofter 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档，免 Cookie）：
 * 1. 每位创作者有独立子域名（*.lofter.com 通配识别）；
 * 2. 文章 H5 页里 window.__initialize_data__ 注入 SSR JSON：
 *    - 图文帖（photoPostView）：photoLinks 优先取无损原图 raw，备选 orign；
 *    - 短视频帖（videoPostView）：videoInfo.originUrl MP4 直链；
 *    - 标签问答（answerDetailData）：images 高清原图；
 *    - 作者：blogInfo.blogNickName / bigAvaImg；
 * 3. 未渲染出 JS 数据时用 OpenGraph 元标签兜底。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA };

/** 从 HTML 中提取 window.__initialize_data__ = {...} 的 JSON（括号配对，容错字符串内花括号） */
export function extractInitializeData(html) {
  const m = html.match(/window\.__initialize_data__\s*=\s*/i);
  if (!m) return null;
  const start = html.indexOf("{", m.index + m[0].length - 1);
  if (start === -1) return null;
  const json = matchBalancedBraces(html, start);
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** 从 start（{ 的下标）开始做花括号配对，返回完整 JSON 串或 null */
function matchBalancedBraces(html, start) {
  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return null;
}

/** photoLinks 元素 → 无损原图地址（优先 raw，备选 orign / 其它字符串形态） */
export function pickPhotoLinkUrl(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return item.raw || item.orign || item.origin || item.orignal || item.normal || "";
}

/**
 * 从 __initialize_data__ 提取 { kind, title, author, avatar, url, images, desc }
 * kind: "video" | "image"（决定最终 type，图集首图不是视频直链）
 */
export function buildResultFromPostData(initialData) {
  const postView = initialData?.postData?.postView;
  const blogInfo = initialData?.postData?.blogInfo || postView?.blogInfo;
  const author = blogInfo?.blogNickName || "";
  const avatar = blogInfo?.bigAvaImg || "";
  if (!postView) return null;

  // 图文帖
  const photoLinks = postView.photoPostView?.photoLinks;
  if (Array.isArray(photoLinks) && photoLinks.length > 0) {
    const images = photoLinks.map(pickPhotoLinkUrl).filter(Boolean);
    if (images.length > 0) {
      return {
        kind: "image",
        title: postView.title || "LOFTER 图集",
        author,
        avatar,
        url: images[0],
        images,
        desc: postView.content || "",
      };
    }
  }

  // 短视频帖
  const videoUrl = postView.videoPostView?.videoInfo?.originUrl;
  if (typeof videoUrl === "string" && videoUrl.startsWith("http")) {
    return {
      kind: "video",
      title: postView.title || "LOFTER 视频",
      author,
      avatar,
      url: videoUrl,
      images: [],
      cover: postView.videoPostView?.videoInfo?.firstFrameUrl || "",
      desc: postView.content || "",
    };
  }

  return null;
}

/** 标签问答 answerDetailData → 图集 */
export function buildResultFromAnswer(initialData) {
  const answer = initialData?.answerDetailData;
  if (!answer) return null;
  const images = (answer.images || [])
    .map(pickPhotoLinkUrl)
    .filter(Boolean);
  if (images.length === 0) return null;
  return {
    kind: "image",
    title: answer.title || "LOFTER 问答",
    author: answer.blogInfo?.blogNickName || "",
    avatar: answer.blogInfo?.bigAvaImg || "",
    url: images[0],
    images,
    desc: answer.content || "",
  };
}

/** OpenGraph 兜底 */
export function getOgFallback(html) {
  const meta = (prop) => {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`,
      "i"
    );
    const m = html.match(re);
    if (m) return m[1];
    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`,
      "i"
    );
    return html.match(re2)?.[1] || "";
  };
  return {
    title: meta("og:title"),
    cover: meta("og:image"),
    video: meta("og:video:url") || meta("og:video"),
    desc: meta("og:description"),
  };
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isLofterUrl(shareUrl) {
  try {
    return /(^|\.)lofter\.com$/i.test(new URL(shareUrl).hostname);
  } catch {
    return false;
  }
}

async function lofterParse(shareUrl) {
  if (typeof shareUrl !== "string" || !isLofterUrl(shareUrl)) {
    return { code: 400, msg: "链接无效：需要 lofter.com 的文章链接" };
  }

  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `LOFTER 页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `LOFTER 页面请求异常：${e.message}` };
  }

  const og = getOgFallback(html);
  const initialData = extractInitializeData(html);
  let built = null;
  if (initialData) {
    built = buildResultFromPostData(initialData) || buildResultFromAnswer(initialData);
  }

  const images = built?.images && built.images.length > 0 ? built.images : og.cover ? [og.cover] : [];
  // 视频直链：SSR 数据的 originUrl，或 SSR 缺失时的 og:video 兜底
  const videoUrl = built?.kind === "video" ? built.url : og.video || "";
  const author = built?.author || "";
  const avatar = built?.avatar || "";

  if (!videoUrl && images.length === 0) {
    return { code: 404, msg: "LOFTER 内容中未找到可下载的媒体（视频/图集）" };
  }

  const data = {
    title: built?.title || og.title || "LOFTER 内容",
    desc: stripHtml(built?.desc || og.desc),
    author,
    avatar,
    cover: built?.cover || images[0] || "",
  };

  if (videoUrl) {
    data.type = "video";
    data.url = videoUrl;
    if (images.length > 0) data.images = images;
  } else {
    data.type = "image";
    data.url = images[0];
    data.images = images;
  }

  return { code: 200, msg: "解析成功", data };
}

export default lofterParse;
