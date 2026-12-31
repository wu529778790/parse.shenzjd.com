/**
 * Soul App 解析（纯函数模块，无 HTTP 边界）
 * 由 /api/soul 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：话题分享短链 https://w13.soulsmile.cn/activity/#/web/topic/detail?
 *    postIdEcpt=...&sign=...&signVersion=...（参数在 URL hash 片段里，需要单独解析）；
 * 2. Web 话题详情接口：GET https://api-h5.soulapp.cn/html/v3/post/detail，
 *    携带 postIdEcpt / sign / signVersion，data.post 为帖子主体；
 * 3. 作者信息：GET https://api-h5.soulapp.cn/html/v2/user/info?userIdEcpt=...，
 *    补充昵称与头像；
 * 4. 媒体提取：attachments 数组中 type==='VIDEO' 为无水印视频（fileUrl +
 *    videoCoverUrl/ext.videoCoverUrl 封面），其它为瞬间图集
 *    （fileUrl / imageUrl / imageOriginUrl / pictureUrl 择优），
 *    type==='AUDIO' 为音频瞬间（fileUrl）。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const SOUL_HOST_RE = /(^|\.)soulsmile\.cn$|(^|\.)soulapp\.cn$/i;
const POST_DETAIL_API = "https://api-h5.soulapp.cn/html/v3/post/detail";
const USER_INFO_API = "https://api-h5.soulapp.cn/html/v2/user/info";
const API_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Accept: "application/json, text/plain, */*",
  Referer: "https://w13.soulsmile.cn/",
  Origin: "https://w13.soulsmile.cn",
};

/** 归一化媒体地址（处理 JSON 转义的 \/ 与协议相对地址） */
export function normalizeSoulUrl(url) {
  const u = String(url || "").replace(/\\\//g, "/");
  if (!u) return "";
  if (u.startsWith("//")) return `https:${u}`;
  return u;
}

/**
 * 从分享链接提取 Soul 帖子参数（postIdEcpt / sign / signVersion）。
 * 参数可能在查询串或 hash 片段（#/web/topic/detail?...）里，二者合并取先到者。
 * 域名不符或缺少必填参数返回 null。
 */
export function extractSoulParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  if (!SOUL_HOST_RE.test(parsed.hostname)) return null;

  const merged = new URLSearchParams(parsed.search);
  if (parsed.hash.includes("?")) {
    const fragQuery = new URLSearchParams(parsed.hash.slice(parsed.hash.indexOf("?") + 1));
    for (const [key, value] of fragQuery.entries()) {
      if (!merged.get(key)) merged.set(key, value);
    }
  }
  const postIdEcpt = merged.get("postIdEcpt") || "";
  const sign = merged.get("sign") || "";
  const signVersion = merged.get("signVersion") || "";
  if (!postIdEcpt || !sign || !signVersion) return null;
  return { postIdEcpt, sign, signVersion };
}

/** 拆分 attachments：视频（含封面）与图集、音频 */
export function collectAttachments(post) {
  const attachments = Array.isArray(post?.attachments) ? post.attachments : [];
  let videoUrl = "";
  let videoCover = "";
  let audioUrl = "";
  const images = [];

  for (const item of attachments) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").toUpperCase();
    const fileUrl = normalizeSoulUrl(item.fileUrl);
    if (type === "VIDEO") {
      if (fileUrl && !videoUrl) videoUrl = fileUrl;
      let ext = {};
      try {
        ext = typeof item.ext === "string" ? JSON.parse(item.ext) : item.ext || {};
      } catch {
        ext = {};
      }
      videoCover =
        videoCover ||
        normalizeSoulUrl(item.videoCoverUrl || ext.videoCoverUrl || "");
    } else if (type === "AUDIO") {
      if (fileUrl && !audioUrl) audioUrl = fileUrl;
    } else {
      const url =
        fileUrl ||
        normalizeSoulUrl(item.imageUrl) ||
        normalizeSoulUrl(item.imageOriginUrl) ||
        normalizeSoulUrl(item.pictureUrl);
      if (url) images.push(url);
    }
  }
  return { videoUrl, videoCover, audioUrl, images };
}

/** 请求 Soul H5 JSON 接口，失败返回 null */
async function fetchSoulJson(apiUrl, params) {
  try {
    const res = await fetch(`${apiUrl}?${new URLSearchParams(params)}`, {
      headers: API_HEADERS,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

async function soulParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }

  const params = extractSoulParams(shareUrl);
  if (!params) {
    return { code: 400, msg: "链接无效：需要 Soul 话题分享链接（缺少 postIdEcpt 等参数）" };
  }

  const detail = await fetchSoulJson(POST_DETAIL_API, params);
  const post = detail?.data?.post;
  if (!detail?.success || !post || typeof post !== "object") {
    return { code: 404, msg: "Soul 帖子不存在或已被删除" };
  }

  // 作者信息（非阻塞补充）
  let user = {};
  if (post.authorIdEcpt) {
    const userResp = await fetchSoulJson(USER_INFO_API, {
      userIdEcpt: post.authorIdEcpt,
    });
    if (userResp?.success && userResp.data && typeof userResp.data === "object") {
      user = userResp.data;
    }
  }

  const { videoUrl, videoCover, audioUrl, images } = collectAttachments(post);
  if (!videoUrl && !audioUrl && images.length === 0) {
    return { code: 404, msg: "Soul 瞬间中未找到可下载的媒体" };
  }

  const content = typeof post.content === "string" ? post.content : "";
  const title = typeof post.title === "string" && post.title ? post.title : "";

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || content.slice(0, 40) || "Soul 瞬间",
      desc: content || undefined,
      author: user.nickName || "",
      avatar: normalizeSoulUrl(user.headImgurl) || "",
      cover: videoCover || images[0] || "",
      type: videoUrl ? "video" : audioUrl ? "music" : "image",
      url: videoUrl || audioUrl || images[0],
      images: images.length > 0 ? images : undefined,
      audioUrl: audioUrl || undefined,
    },
  };
}

export default soulParse;
