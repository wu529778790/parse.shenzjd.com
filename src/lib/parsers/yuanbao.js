/**
 * 腾讯元宝公开对话/生图/AI 视频分享解析（纯函数模块，无 HTTP 边界）
 * 由 /api/yuanbao 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现）：
 * 1. 链接形态：yb.tencent.com/s/{shareId}（对话短链，跟随重定向）、
 *    yuanbao.tencent.com/bot/app/share/beautifulPhotos/{id}?userId=...（独立图片）、
 *    yb.tencent.com/s/bot/app/share/loadingVideo/{id}（独立视频）；
 * 2. 对话分享页是 Next.js SSR：script#__NEXT_DATA__ →
 *    props.pageProps.fullChatShareData.chat.convs[]，只收集 speaker === "ai"
 *    的多媒体结果（避免把用户上传的参考图当成生成结果）：
 *    speechesV2[].extra.replaces[].multimedias[]；
 * 3. 媒体地址优先级 downloadUrl → url → resourceUrl → playUrl → videoUrl，
 *    封面优先 downloadCoverUrl → cover → coverUrl → thumbnailUrl → previewUrl；
 *    官方水印已写入文件，接口侧不存在无水印通道，取的是最高清晰度官方原画；
 * 4. 独立图片/视频分享页优先 pageProps.shareDetailData，缺数据时兜底公开接口
 *    POST https://yb.tencent.com/api/share/general_share_detail（shareType/shareId/userId，
 *    可能因内容过期或风控返回空结果）；env YUANBAO_COOKIE 为可选登录态，
 *    仅独立分享接口受限时需要，配置后随请求头透传。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const GENERAL_SHARE_DETAIL_API = "https://yb.tencent.com/api/share/general_share_detail";

const unique = (arr) => [...new Set(arr.filter(Boolean))];

/** 链接识别：仅接受腾讯元宝分享域名 */
export function isYuanbaoUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "yb.tencent.com" || host === "yuanbao.tencent.com";
  } catch {
    return false;
  }
}

/** 提取页面内 Next.js SSR 注入的 __NEXT_DATA__ JSON（失败返回 null） */
export function extractNextData(html) {
  const m = (html || "").match(
    /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** 标题清洗：HTML 实体反转义 + 去掉开头的 [图片]/[视频] 标记 */
export function cleanTitle(value) {
  if (typeof value !== "string") return "";
  let out = value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
  out = out.replace(/^\[(?:图片|视频)\]\s*/, "");
  return out;
}

/** URL 字段校验：http(s) 前缀 + 实体/转义修复 */
export function normalizeUrl(value) {
  if (typeof value !== "string") return "";
  if (!/^https?:\/\//.test(value)) return "";
  return value.replace(/&amp;/g, "&").replace(/\\u0026/g, "&");
}

/** 多媒体节点按优先级取主地址 */
export function pickMultimediaUrl(media) {
  for (const key of ["downloadUrl", "url", "resourceUrl", "playUrl", "videoUrl"]) {
    const u = normalizeUrl(media?.[key]);
    if (u) return u;
  }
  return "";
}

/** 多媒体节点按优先级取封面 */
export function pickMultimediaCover(media) {
  for (const key of ["downloadCoverUrl", "cover", "coverUrl", "thumbnailUrl", "previewUrl"]) {
    const u = normalizeUrl(media?.[key]);
    if (u) return u;
  }
  return "";
}

/** 收集单个 multimedias 节点：type/mediaType/mimeType 含 video 判视频，其余判图片 */
export function collectMultimedia(media, acc) {
  if (!media || typeof media !== "object") return;
  const mediaType = ["type", "mediaType", "mimeType", "display"]
    .map((k) => String(media[k] || "").toLowerCase())
    .join(" ");
  const isVideo = mediaType.includes("video");
  const primary = pickMultimediaUrl(media);
  if (primary) {
    if (isVideo) acc.videos.push(primary);
    else acc.images.push(primary);
  }
  const cover = pickMultimediaCover(media);
  if (cover && (isVideo || !acc.cover)) acc.cover = acc.cover || cover;
}

/** 独立分享页/字段变体兜底：按 key 名深递归归类（跳过 avatar/icon/logo 等非内容字段） */
export function collectDirectMedia(data, acc) {
  if (Array.isArray(data)) {
    for (const item of data) collectDirectMedia(item, acc);
    return;
  }
  if (!data || typeof data !== "object") return;
  for (const [key, value] of Object.entries(data)) {
    const keyLower = key.toLowerCase();
    if (typeof value === "string") {
      const url = normalizeUrl(value);
      if (!url) continue;
      if (["avatar", "icon", "logo", "target"].some((t) => keyLower.includes(t))) continue;
      if (keyLower.includes("video") || keyLower.includes("playurl")) {
        acc.videos.push(url);
      } else if (keyLower.includes("cover") || keyLower.includes("poster") || keyLower.includes("thumbnail")) {
        acc.cover = acc.cover || url;
      } else if (["downloadurl", "imageurl", "image_url"].includes(keyLower)) {
        acc.images.push(url);
      }
    } else if (value && typeof value === "object") {
      collectDirectMedia(value, acc);
    }
  }
}

/** 用户信息 dict → {nickname, authorId, avatar}（全空返回 null） */
export function authorFromDict(data) {
  if (!data || typeof data !== "object") return null;
  const nickname = data.name || data.nickname || data.nick || "";
  const authorId = data.userId || data.id || data.uid || "";
  const avatar = data.imageUrl || data.avatar || data.avatarUrl || "";
  if (!nickname && !authorId && !avatar) return null;
  return { nickname: String(nickname), authorId: String(authorId), avatar };
}

/** 作者：chat.userInfo 优先，回退到 human 对话的 role（并补 userId） */
export function extractAuthor(chat, conversations = []) {
  let author = authorFromDict(chat?.userInfo);
  for (const conv of conversations) {
    if (!conv || typeof conv !== "object" || conv.speaker !== "human") continue;
    const candidate = authorFromDict(conv.role);
    if (candidate) {
      if (!candidate.authorId && conv.userId) candidate.authorId = String(conv.userId);
      if (!author) author = candidate;
      else {
        for (const key of ["nickname", "authorId", "avatar"]) {
          if (!author[key] && candidate[key]) author[key] = candidate[key];
        }
      }
      break;
    }
  }
  return author;
}

/** 标题缺失时回退到首条 human 对话的 displayPrompt / speech */
export function findPrompt(conversations = []) {
  for (const conv of conversations || []) {
    if (!conv || typeof conv !== "object" || conv.speaker !== "human") continue;
    const prompt = typeof conv.displayPrompt === "string" ? conv.displayPrompt : conv.speech;
    if (typeof prompt === "string" && prompt.trim()) return cleanTitle(prompt);
  }
  return "腾讯元宝分享";
}

/** 解析 fullChatShareData.chat（AI 生成结果 + 分享卡片信息） */
export function parseChatShare(payload, acc) {
  const chat = payload?.chat && typeof payload.chat === "object" ? payload.chat : {};
  const card = chat.shareCardInfo && typeof chat.shareCardInfo === "object" ? chat.shareCardInfo : {};
  const conversations = Array.isArray(chat.convs) ? chat.convs : [];

  acc.title = cleanTitle(card.title);
  acc.author = extractAuthor(chat, conversations);

  for (const conv of conversations) {
    if (!conv || typeof conv !== "object" || conv.speaker !== "ai") continue;
    for (const speech of Array.isArray(conv.speechesV2) ? conv.speechesV2 : []) {
      if (!speech || typeof speech !== "object") continue;
      const replaces = speech.extra?.replaces;
      for (const replace of Array.isArray(replaces) ? replaces : []) {
        if (!replace || typeof replace !== "object") continue;
        for (const media of Array.isArray(replace.multimedias) ? replace.multimedias : []) {
          collectMultimedia(media, acc);
        }
      }
    }
  }

  if (!acc.title) acc.title = findPrompt(conversations);

  // 分享卡片封面：视频类型只作封面，图片类型且未收集到图时补进图集
  const cardImage = normalizeUrl(card.coverUrl || card.imageUrl);
  const imageFrom = String(card.imageFrom || "").toLowerCase();
  if (cardImage) {
    if (imageFrom.includes("video")) {
      acc.cover = acc.cover || cardImage;
    } else if (acc.images.length === 0) {
      acc.images.push(cardImage);
      acc.cover = acc.cover || cardImage;
    }
  }
}

/** 解析独立分享详情（shareDetailData / general_share_detail 接口返回） */
export function parseShareDetail(detail, acc) {
  if (!detail || typeof detail !== "object") return;
  if (!acc.title) {
    acc.title = cleanTitle(detail.title || detail.prompt);
  }
  let extra = detail.extra;
  if (typeof extra === "string") {
    try {
      extra = JSON.parse(extra);
    } catch {
      extra = null;
    }
  }
  if (extra && typeof extra === "object") collectDirectMedia(extra, acc);
  collectDirectMedia(detail, acc);
  if (!acc.author) acc.author = authorFromDict(detail.userInfo || detail.author);
}

/** 独立分享页兜底接口（内容过期/风控/删除时返回 null） */
async function fetchStandaloneShareDetail(pageUrl, pageProps, cookie) {
  let path = "";
  let userId = "";
  try {
    const parsed = new URL(pageUrl);
    path = parsed.pathname;
    userId = parsed.searchParams.get("userId") || "";
  } catch {
    return null;
  }
  if (!path.includes("/bot/app/share/")) return null;

  const shareId =
    (pageProps && typeof pageProps === "object" ? pageProps.shareId : "") ||
    path.replace(/\/+$/, "").split("/").pop();
  if (!shareId) return null;

  const headers = {
    "User-Agent": DEFAULT_MOBILE_UA,
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    Origin: "https://yb.tencent.com",
    Referer: pageUrl,
    "X-Requested-With": "XMLHttpRequest",
    "x-source": "web",
    "x-verify-flag": "1",
  };
  if (cookie) headers.Cookie = cookie;

  try {
    const res = await fetch(GENERAL_SHARE_DETAIL_API, {
      method: "POST",
      headers,
      body: JSON.stringify({ shareType: "videoWeb", shareId, userId }),
    });
    if (!res.ok) return null;
    const payload = await res.json();
    if (payload && typeof payload === "object" && !payload.error) return payload;
    return null;
  } catch {
    return null;
  }
}

async function yuanbaoParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  if (!isYuanbaoUrl(shareUrl)) {
    return { code: 400, msg: "链接无效：需要腾讯元宝分享链接" };
  }

  const cookie = process.env.YUANBAO_COOKIE || "";
  const headers = {
    "User-Agent": DEFAULT_MOBILE_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  if (cookie) headers.Cookie = cookie;

  let pageUrl = shareUrl;
  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers });
    if (!res.ok) {
      return { code: 400, msg: `腾讯元宝分享页请求失败（HTTP ${res.status}）` };
    }
    if (res.url) pageUrl = res.url;
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `腾讯元宝分享页请求异常：${e.message}` };
  }

  const acc = { title: "", author: null, cover: "", videos: [], images: [] };
  const payload = extractNextData(html);
  const pageProps = payload?.props?.pageProps;
  const fullShare =
    pageProps && typeof pageProps === "object" && pageProps.fullChatShareData &&
    typeof pageProps.fullChatShareData === "object"
      ? pageProps.fullChatShareData
      : null;
  const detailData =
    pageProps && typeof pageProps === "object" && pageProps.shareDetailData &&
    typeof pageProps.shareDetailData === "object"
      ? pageProps.shareDetailData
      : null;

  if (fullShare) parseChatShare(fullShare, acc);
  if (detailData) parseShareDetail(detailData, acc);
  if (!fullShare && !detailData && pageProps && typeof pageProps === "object") {
    collectDirectMedia(pageProps, acc);
  }

  // 标题兜底 <title> 标签
  if (!acc.title) {
    const m = html.match(/<title>([\s\S]*?)<\/title>/i);
    if (m) acc.title = cleanTitle(m[1]);
  }

  acc.videos = unique(acc.videos);
  acc.images = unique(acc.images);

  // 独立分享页首屏无媒体 → 兜底公开接口
  if (acc.videos.length === 0 && acc.images.length === 0) {
    const detail = await fetchStandaloneShareDetail(pageUrl, pageProps, cookie);
    if (detail) {
      parseShareDetail(detail, acc);
      acc.videos = unique(acc.videos);
      acc.images = unique(acc.images);
    }
  }

  const isVideo = acc.videos.length > 0;
  if (!isVideo && acc.images.length === 0) {
    return {
      code: 404,
      msg: "未在腾讯元宝分享中找到可下载的媒体（可能已删除、过期或需配置 YUANBAO_COOKIE）",
    };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: acc.title || "腾讯元宝分享",
      desc: undefined,
      author: acc.author?.nickname || "",
      avatar: acc.author?.avatar || "",
      cover: acc.cover || acc.images[0] || "",
      type: isVideo ? "video" : "image",
      url: isVideo ? acc.videos[0] : acc.images[0],
      images: !isVideo && acc.images.length > 0 ? acc.images : undefined,
      videos: isVideo && acc.videos.length > 1
        ? acc.videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u }))
        : undefined,
    },
  };
}

export default yuanbaoParse;
