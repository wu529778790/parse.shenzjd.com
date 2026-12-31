/**
 * 即梦 AI（jimeng.jianying.com）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/jimeng 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：短链 /s/xxx、社区作品长链 /ai-tool/share/item/<published_item_id>、
 *    同款/草稿/生成记录回流长链 /activities/reflux/mproject?id=...；
 *    ID 优先取 Query（published_item_id/item_id/id/work_id/feed_id/projectId），
 *    其次取路径中最后一段 ≥10 位纯数字；短链或缺 ID 时跟随 302 后再取；
 * 2. 有 ID 先走官方社区作品接口 POST /mweb/v1/get_item_info
 *    （published_item_id），ret==0 时信息最全：origin_video/transcoded_video
 *    多档转码流 + cover_url_map 封面 + image_infos 生图图集；
 *    若返回 itemId not exist（ret 2032/1000，同款项目 ID 非社区作品 ID），
 *    自动降级到活动回流接口；
 * 3. 回流链接（含 reflux/mproject/share_token）走
 *    POST /luckycat/cn/jianying/campaign/v1/dreamina/share/landing_page
 *    （appid: 581595，body 携带完整 query_params 与 item_id/sec_uid），
 *    优先取 download_info.watermark_ending_url（仅片尾带 logo、主体无
 *    常驻角标），其次 video_url、download_info.url；
 * 4. 防盗链清洗：移除 lr 参数，并将 cd 水印位（第三段 1）强制置 0；
 *    生图按 original → 4096 → 2400 → 1080 → 720 优先级择最高画质原图。
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";

const ITEM_API = "https://jimeng.jianying.com/mweb/v1/get_item_info";
const CAMPAIGN_API =
  "https://jimeng.jianying.com/luckycat/cn/jianying/campaign/v1/dreamina/share/landing_page";

const API_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Content-Type": "application/json",
  "User-Agent": DESKTOP_UA,
  appid: "581595",
  "device-platform": "web",
};

const IMAGE_QUALITY_PRIORITY = ["original", "4096", "2400", "1080", "720"];
const COVER_QUALITY_PRIORITY = [
  "original",
  "4096",
  "2400",
  "1080",
  "720",
  "480",
  "360",
];

/** 从链接中提取作品 ID（Query 优先，其次路径末段 ≥10 位纯数字），失败返回 null */
export function extractItemId(urlStr) {
  if (typeof urlStr !== "string" || !urlStr) return null;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  for (const key of [
    "published_item_id",
    "item_id",
    "id",
    "work_id",
    "feed_id",
    "projectId",
  ]) {
    const value = parsed.searchParams.get(key);
    if (value && /^\d+$/.test(value)) return value;
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  for (const part of parts.reverse()) {
    if (/^\d{10,}$/.test(part)) return part;
  }
  return null;
}

/** 从落地页 HTML 中提取作品 ID（兼容各类注入字段名） */
export function extractItemIdFromHtml(html) {
  if (typeof html !== "string" || !html) return null;
  const patterns = [
    /["']published_item_id["']\s*:\s*["']?(\d{10,25})/,
    /["']item_id["']\s*:\s*["']?(\d{10,25})/,
    /["']itemId["']\s*:\s*["']?(\d{10,25})/,
    /["']work_id["']\s*:\s*["']?(\d{10,25})/,
    /["']feed_id["']\s*:\s*["']?(\d{10,25})/,
    /["']id["']\s*:\s*["']?(\d{15,25})/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

/** 防盗链清洗：移除 lr 参数；cd 水印位（第三段）由 1 置 0 */
export function sanitizeVideoUrl(url) {
  if (typeof url !== "string" || !url) return url;
  url = url
    .replace(/\?lr=[^&]*&/, "?")
    .replace(/\?lr=[^&]*$/, "")
    .replace(/&lr=[^&]*/g, "");
  url = url.replace(
    /cd=0(%7C|\|)0(%7C|\|)1(%7C|\|)(\d+)/,
    (_m, s1, s2, s3, d) => `cd=0${s1}0${s2}0${s3}${d}`
  );
  return url;
}

/** 从多分辨率映射中按优先级取最高画质 URL，取不到时取第一个可用值 */
export function pickQualityUrl(urlMap, priority = IMAGE_QUALITY_PRIORITY) {
  if (!urlMap || typeof urlMap !== "object") return "";
  for (const quality of priority) {
    const url = urlMap[quality];
    if (typeof url === "string" && url) return url;
  }
  for (const url of Object.values(urlMap)) {
    if (typeof url === "string" && url) return url;
  }
  return "";
}

/** 多档转码流按分辨率×码率择优（origin/1080p/720p 等） */
export function bestTranscodedUrl(transcoded) {
  if (!transcoded || typeof transcoded !== "object") return "";
  let bestUrl = "";
  let bestScore = [-1, -1];
  for (const item of Object.values(transcoded)) {
    if (!item || typeof item !== "object" || !item.video_url) continue;
    const score = [
      (parseInt(item.width, 10) || 0) * (parseInt(item.height, 10) || 0),
      parseInt(item.br || item.bitrate, 10) || 0,
    ];
    if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      bestScore = score;
      bestUrl = item.video_url;
    }
  }
  return bestUrl;
}

/** 社区作品 get_item_info 返回的 detail → 统一媒体结构 */
export function formatItemDetail(detail) {
  const common = detail?.common_attr || {};
  const author = detail?.author || {};
  const video = detail?.video || {};
  const originVideo = video.origin_video || {};
  const transcoded = video.transcoded_video || {};

  let primaryVideo = "";
  const transcodedOrigin =
    transcoded.origin && typeof transcoded.origin === "object"
      ? transcoded.origin
      : null;
  if (transcodedOrigin?.video_url) primaryVideo = transcodedOrigin.video_url;
  if (!primaryVideo && originVideo.video_url) primaryVideo = originVideo.video_url;
  if (!primaryVideo) primaryVideo = bestTranscodedUrl(transcoded);
  primaryVideo = sanitizeVideoUrl(primaryVideo);

  const coverUrl =
    pickQualityUrl(common.cover_url_map, COVER_QUALITY_PRIORITY) ||
    common.cover_url ||
    video.cover_url ||
    "";

  // 生图图集：image_infos / image_list / images 三种字段形态兼容
  const images = [];
  const rawImages =
    detail?.image_infos || detail?.image_list || detail?.images || [];
  if (Array.isArray(rawImages)) {
    for (const img of rawImages) {
      if (typeof img === "string" && img.startsWith("http")) {
        images.push(img);
      } else if (img && typeof img === "object") {
        const urlMap = img.image_url_map || img.cover_url_map || {};
        const url =
          pickQualityUrl(urlMap) ||
          img.image_url ||
          img.url ||
          img.origin_url ||
          img.main_url ||
          "";
        if (url) images.push(url);
      }
    }
  }
  const uniqueImages = [...new Set(images)];

  // 无视频无图集但有封面时，封面兜底为单图输出
  const finalImages = uniqueImages.length > 0 ? uniqueImages : coverUrl ? [coverUrl] : [];

  const videoList = [];
  if (primaryVideo) videoList.push(primaryVideo);
  for (const item of Object.values(transcoded)) {
    const url = item && typeof item === "object" ? sanitizeVideoUrl(item.video_url) : "";
    if (url && !videoList.includes(url)) videoList.push(url);
  }

  return {
    title: common.title || "",
    desc: common.description || "",
    videoUrl: primaryVideo,
    videoList,
    coverUrl,
    author: {
      nickname: author.name || "",
      avatar: author.avatar_url || "",
      authorId: String(author.uid || author.sec_uid || ""),
    },
    images: finalImages,
  };
}

/** 活动回流 landing_page 返回 → 统一媒体结构（片尾水印版优先） */
export function formatCampaignData(data) {
  const pageInfo = data?.page_info || {};
  const creation = pageInfo.creation || {};
  const meta = creation.metadata || {};
  const userInfo = pageInfo.user_info || creation.author || {};

  const rawVideo = meta.video_url || creation.video_url || "";
  const downloadInfo =
    meta.download_info && typeof meta.download_info === "object"
      ? meta.download_info
      : {};

  const candidates = [];
  for (const candidate of [
    downloadInfo.watermark_ending_url,
    rawVideo,
    downloadInfo.url,
  ]) {
    if (typeof candidate === "string" && candidate.startsWith("http")) {
      const cleaned = sanitizeVideoUrl(candidate);
      if (!candidates.includes(cleaned)) candidates.push(cleaned);
    }
  }

  const images = [];
  const rawImages = creation.image_list || meta.image_list || creation.images || [];
  if (Array.isArray(rawImages)) {
    for (const img of rawImages) {
      if (typeof img === "string" && img.startsWith("http")) {
        images.push(img);
      } else if (img && typeof img === "object") {
        const url = img.image_url || img.url || img.origin_url || "";
        if (url) images.push(url);
      }
    }
  }
  const uniqueImages = [...new Set(images)];

  const coverUrl = meta.cover_url || creation.cover_url || pageInfo.cover_url || "";
  const finalImages = uniqueImages.length > 0 ? uniqueImages : coverUrl ? [coverUrl] : [];

  return {
    title: meta.title || creation.prompt || pageInfo.title || "",
    desc: meta.description || creation.desc || pageInfo.desc || "",
    videoUrl: candidates[0] || "",
    videoList: candidates,
    coverUrl,
    author: {
      nickname: userInfo.name || userInfo.nickname || "",
      avatar: userInfo.avatar_url || userInfo.avatar || "",
      authorId: String(userInfo.uid || userInfo.sec_uid || userInfo.author_id || ""),
    },
    images: finalImages,
  };
}

/** 统一媒体结构 → 契约 data（视频优先，其次图集） */
function buildResult(formatted, fallbackTitle) {
  const { videoUrl, videoList, images } = formatted;
  if (!videoUrl && images.length === 0) return null;

  const author = formatted.author || {};
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: formatted.title || fallbackTitle,
      desc: formatted.desc || undefined,
      author: author.nickname || "",
      avatar: author.avatar || "",
      cover: formatted.coverUrl || images[0] || "",
      type: videoUrl ? "video" : "image",
      url: videoUrl || images[0],
      videos:
        videoUrl && videoList.length > 1
          ? videoList.map((u, i) => ({
              title: i === 0 ? undefined : `清晰度 ${i + 1}`,
              url: u,
            }))
          : undefined,
      images: images.length > 0 ? images : undefined,
    },
  };
}

async function tryCampaignApi(targetUrl, itemId) {
  let queryObject = {};
  try {
    queryObject = Object.fromEntries(new URL(targetUrl).searchParams);
  } catch {
    queryObject = {};
  }
  const secUid = queryObject.share_sec_uid || queryObject.author_id || "";

  const buildPayload = (withItemId) => {
    const payload = { query_params: queryObject };
    if (withItemId && itemId) payload.item_id = String(itemId);
    if (secUid) payload.sec_uid = String(secUid);
    return payload;
  };

  // 先带 item_id 请求，失败且链接带 query 时去 item_id 重试一次
  for (const withItemId of [true, false]) {
    if (withItemId && !itemId) continue;
    if (!withItemId && Object.keys(queryObject).length === 0) continue;
    try {
      const res = await fetch(CAMPAIGN_API, {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify(buildPayload(withItemId)),
      });
      if (!res.ok) continue;
      const payload = await res.json();
      if (payload && payload.err_no === 0 && payload.data) {
        const formatted = formatCampaignData(payload.data);
        if (formatted.videoUrl || formatted.images.length > 0) return formatted;
      }
    } catch {
      // 降级请求失败则继续
    }
  }
  return null;
}

async function jimengParse(shareUrl) {
  let parsed;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)jimeng\.jianying\.com$/.test(parsed.hostname.toLowerCase())) {
    return { code: 400, msg: "链接无效：需要即梦AI分享链接" };
  }

  let targetUrl = shareUrl;
  let itemId = extractItemId(targetUrl);
  let html = "";

  // 短链 /s/ 或尚未提取到 ID：跟随 302 拿落地页长链与页面内容
  if (!itemId || targetUrl.includes("/s/")) {
    try {
      const res = await fetch(targetUrl, {
        redirect: "follow",
        headers: { "User-Agent": DESKTOP_UA },
      });
      if (res.url) targetUrl = res.url;
      if (res.ok) {
        html = await res.text();
      }
      itemId = itemId || extractItemId(targetUrl) || extractItemIdFromHtml(html);
    } catch {
      // 跟随失败按原 URL 继续
    }
  }

  let formatted = null;

  // 1. 有 ID 先走社区作品接口（信息最全），失败自动降级活动回流接口
  if (itemId) {
    try {
      const res = await fetch(ITEM_API, {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({ published_item_id: itemId }),
      });
      if (res.ok) {
        const payload = await res.json();
        if (payload && String(payload.ret) === "0" && payload.data) {
          formatted = formatItemDetail(payload.data);
        }
        // itemId not exist（ret 2032/1000）：同款项目 ID 需走回流接口
        if (!formatted) {
          const errmsg = String(payload?.errmsg || "");
          if (
            errmsg.includes("itemId not exist") ||
            ["2032", "1000"].includes(String(payload?.ret))
          ) {
            formatted = await tryCampaignApi(targetUrl, itemId);
          }
        }
      }
    } catch {
      // 接口异常继续降级
    }
  }

  // 2. 回流链接（同款/草稿/生成记录）直接走活动回流接口
  if (!formatted && /reflux|mproject|share_token/.test(targetUrl)) {
    formatted = await tryCampaignApi(targetUrl, itemId);
  }

  if (!formatted) {
    if (!itemId) {
      return { code: 400, msg: "链接无效：无法从即梦AI链接中提取作品 ID" };
    }
    return {
      code: 404,
      msg: "即梦AI作品不存在或已删除（同款/草稿链接需可公开访问）",
    };
  }

  const result = buildResult(formatted, "即梦AI作品");
  if (!result) {
    return { code: 404, msg: "即梦AI作品中未找到可下载的媒体（视频或图集）" };
  }
  return result;
}

export default jimengParse;
