/**
 * 微信视频号解析（纯函数模块，无 HTTP 边界）
 * 由 /api/finder 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档）：
 * 1. 短链 https://weixin.qq.com/sph/{code} 或预览页
 *    channels.weixin.qq.com/finder-preview/pages/sph?id={code}；
 * 2. 媒体流与标题被微信强鉴权：匿名（generalToken: ""）接口不再返回
 *    videoUrl / title / picInfo。完整解析走「腾讯元宝代解析」换临时凭证：
 *    POST yuanbao.tencent.com/api/weixin/get_parse_result（需 YUANBAO_COOKIE，
 *    含 hy_user / hy_token 两个登录凭证）→ playable_url 提取 token + exportId
 *    → POST finder-preview/api/feed/get_feed_info（generalToken + exportId）；
 * 3. 匿名兜底：get_feed_info（shortUri + 空 token）只能取作者昵称/头像/封面，
 *    无媒体时按 403 提示配置 YUANBAO_COOKIE。
 *
 * mediaType: 4 = 视频（videoUrl / h264VideoInfo / h265VideoInfo），
 *            2 = 图集（picInfo[].url，附 bgmInfo.bgmUrl 原声）。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const PREVIEW_PAGE = "https://channels.weixin.qq.com/finder-preview/pages/sph";

/** 从短链/预览页 URL 提取视频号短码（sph/{code} 或 id={code}），限微信域名 */
export function extractShortUri(shareUrl) {
  try {
    const url = new URL(shareUrl);
    const host = url.hostname.toLowerCase();
    const isWeixin =
      host === "weixin.qq.com" ||
      host.endsWith(".weixin.qq.com");
    if (!isWeixin) return "";
    const m = url.pathname.match(/\/sph\/([\w-]+)/);
    if (m) return m[1];
    const id = url.searchParams.get("id");
    if (id && /^[\w-]+$/.test(id)) return id;
    return "";
  } catch {
    return "";
  }
}

/** 深度查找 JSON 中首个指定字段的字符串值 */
function findDeep(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    if (typeof obj[key] === "string" && obj[key]) return obj[key];
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") {
      const found = findDeep(value, keys);
      if (found) return found;
    }
  }
  return "";
}

/**
 * 元宝 get_parse_result 响应 → { token, exportId }
 * playable_url 形如 finder-preview 页面链接，携带 token 与 export_id 参数
 */
export function extractAuthFromPlayableUrl(payload) {
  const playableUrl = findDeep(payload, ["playable_url", "playableUrl"]);
  if (!playableUrl) return null;
  try {
    const url = new URL(playableUrl);
    const token =
      url.searchParams.get("token") ||
      url.searchParams.get("general_token") ||
      "";
    const exportId =
      url.searchParams.get("export_id") ||
      url.searchParams.get("exportId") ||
      url.searchParams.get("eid") ||
      "";
    if (token && exportId) return { token, exportId };
    return null;
  } catch {
    return null;
  }
}

/**
 * feedInfo → { title, author, avatar, cover, videoUrl, images, audioUrl, mediaType }
 */
export function buildResultFromFeedInfo(feedInfo) {
  if (!feedInfo || typeof feedInfo !== "object") return null;
  const mediaType = Number(feedInfo.mediaType) || 0;

  let videoUrl = "";
  if (mediaType === 4 || mediaType === 0) {
    videoUrl =
      feedInfo.videoUrl ||
      feedInfo.h264VideoInfo?.videoUrl ||
      feedInfo.h265VideoInfo?.videoUrl ||
      "";
  }

  const images =
    mediaType === 2 && Array.isArray(feedInfo.picInfo)
      ? feedInfo.picInfo
          .map((p) => (typeof p === "string" ? p : p?.url))
          .filter((u) => typeof u === "string" && u.startsWith("http"))
      : [];

  const audioUrl =
    typeof feedInfo.bgmInfo?.bgmUrl === "string" &&
    feedInfo.bgmInfo.bgmUrl.startsWith("http")
      ? feedInfo.bgmInfo.bgmUrl
      : "";

  const author =
    feedInfo.author?.nickname ||
    feedInfo.nickname ||
    feedInfo.author?.nickName ||
    "";
  const avatar =
    feedInfo.author?.avatar ||
    feedInfo.author?.headImgUrl ||
    feedInfo.headImgUrl ||
    "";

  return {
    title: feedInfo.title || feedInfo.desc || "",
    author,
    avatar,
    cover: feedInfo.coverUrl || feedInfo.coverImgUrl || images[0] || "",
    mediaType,
    videoUrl,
    images,
    audioUrl,
  };
}

function buildHeaders() {
  const headers = {
    "User-Agent": DEFAULT_MOBILE_UA,
    "Content-Type": "application/json",
    Referer: "https://channels.weixin.qq.com/",
  };
  const yuanbaoCookie = process.env.YUANBAO_COOKIE;
  if (yuanbaoCookie) headers.Cookie = yuanbaoCookie;
  return headers;
}

/** 腾讯元宝代解析：换视频号临时凭证（token + exportId），未配置 Cookie 返回 null */
async function fetchAuthViaYuanbao(realUrl) {
  const cookie = process.env.YUANBAO_COOKIE;
  if (!cookie) return null;
  const res = await fetch("https://yuanbao.tencent.com/api/weixin/get_parse_result", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "User-Agent": DEFAULT_MOBILE_UA,
    },
    body: JSON.stringify({ type: "video_channel_url", url: realUrl, scene: 1 }),
  });
  if (!res.ok) return null;
  const payload = await res.json().catch(() => null);
  return payload ? extractAuthFromPlayableUrl(payload) : null;
}

/** finder-preview feed 接口：元宝授权模式（exportId）或匿名模式（shortUri） */
async function fetchFeedInfo({ token = "", exportId = "", shortUri = "" }) {
  const rid = Math.random().toString(36).slice(2, 10);
  const pageUrl = `${PREVIEW_PAGE}?id=${encodeURIComponent(shortUri || exportId)}`;
  const body = token
    ? { baseReq: { generalToken: token }, exportId }
    : { baseReq: { generalToken: "" }, shortUri };
  const res = await fetch(
    `https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info?_rid=${rid}&_pageUrl=${encodeURIComponent(
      pageUrl
    )}`,
    {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.data?.feedInfo || json?.data || null;
}

async function finderParse(shareUrl) {
  const shortUri = extractShortUri(shareUrl || "");
  if (!shortUri) {
    return {
      code: 400,
      msg: "链接无效：需要视频号分享短链（weixin.qq.com/sph/...）或预览页链接",
    };
  }

  const realUrl = `${PREVIEW_PAGE}?id=${shortUri}`;

  // 完整链路：元宝 Cookie 换临时凭证（未配置则走匿名兜底）
  const auth = await fetchAuthViaYuanbao(realUrl).catch(() => null);
  const feedInfo = auth
    ? await fetchFeedInfo({ token: auth.token, exportId: auth.exportId, shortUri }).catch(() => null)
    : await fetchFeedInfo({ shortUri }).catch(() => null);

  const built = buildResultFromFeedInfo(feedInfo);
  const hasMedia = built && (built.videoUrl || built.images.length > 0);

  if (!hasMedia) {
    if (built && (built.author || built.cover)) {
      // 匿名模式只能拿到作者与封面：媒体流被微信强鉴权
      return {
        code: 403,
        msg: "视频号媒体流受微信鉴权保护：服务端需配置 YUANBAO_COOKIE（腾讯元宝凭证）才能解析视频/图集",
      };
    }
    return { code: 404, msg: "视频号内容解析失败（内容可能已删除或链接失效）" };
  }

  const data = {
    title: built.title || "视频号内容",
    author: built.author,
    avatar: built.avatar,
    cover: built.cover,
  };

  if (built.videoUrl) {
    data.type = "video";
    data.url = built.videoUrl;
  } else {
    data.type = "image";
    data.url = built.images[0];
    data.images = built.images;
  }
  if (built.audioUrl) data.audioUrl = built.audioUrl;

  return { code: 200, msg: "解析成功", data };
}

export default finderParse;
