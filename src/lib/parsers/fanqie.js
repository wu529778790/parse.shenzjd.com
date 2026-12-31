/**
 * 番茄小说 / 红果短剧 / 红果漫剧（fanqie）推广落地页解析（纯函数模块，无 HTTP 边界）
 * 由 /api/fanqie 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 分享链接形态：
 *    - 红果短剧分享链 https://novelquickapp.com/s/{码}/
 *    - 红果官网直链 https://hongguoduanju.com/detail?series_id=...、/player/{sid}/{cid}
 *    - 番茄小说 https://changdunovel.com/t/{码}/
 *    - 红果漫剧 https://kylin.hainanyuyue.com/s/{码}/
 * 2. 短链 302 跟随到字节跳动 /ug/pages/video-animation-share 推广落地页；
 * 3. 落地页脚本 window._ROUTER_DATA → loaderData["video-animation-share_page"]
 *    .pageData.series_data 内含剧名与 play_url（兜底 ld+json 的 contentUrl、og:image）；
 * 4. ⚠️ 推广落地页通常只给 30 秒试看：play_url 带 &start=0&end=30，且 CDN 鉴权签名
 *    覆盖整个 Query，改参数必 403。此时走官网公开兜底（免签名、免设备注册）：
 *    GET hongguoduanju.com/detail?series_id= 取准确剧名、封面与 vid_list 里
 *    的 v1_ 分集令牌，POST /api/video/protected/fallback-play-info
 *    换未加密完整分集 MP4 直链。仅在未带分集 id（默认取第一集）时置换地址，
 *    严禁跨集错配；带分集 id 时无法定位序号（App 协议需 Argus 等五件套签名，
 *    此处不实现），只补全剧名/封面，沿用分享页原有可播链接；
 * 5. ⚠️ 字节短剧 CDN（qznovel.com / fqnovel.com / qznovelvod.com）有 Referer
 *    防盗链：带第三方 Referer 返回 403，无 Referer 正常播放。前端播放/下载时
 *    需剥离 Referer（rel="noreferrer" 或代理转发）。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const MOBILE_UA = DEFAULT_MOBILE_UA;
const WEB_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const WEB_HEADERS = {
  "User-Agent": WEB_UA,
  Referer: "https://hongguoduanju.com/",
};

/** 官网详情页（v1_ 分集令牌来源）与公开兜底播放接口 */
const WEB_DETAIL_URL = "https://hongguoduanju.com/detail";
const WEB_FALLBACK_PLAY_URL =
  "https://hongguoduanju.com/api/video/protected/fallback-play-info";

/** 试看链接特征：查询串里带 end=<秒数>（签名覆盖全 Query，不可修改） */
export const PREVIEW_MARK = /[?&]end=\d+/;

/** 分享链归属域名（含子域） */
const HOST_PATTERN =
  /(^|\.)(novelquickapp|hongguoduanju|changdunovel|fqnovel|hainanyuyue)\.com$/;

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);

/** JSON 字符串反转义（\u002F、\/、\u0026、&amp; 等），失败退回手工替换 */
export function cleanUrl(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let url = raw;
  try {
    url = JSON.parse(`"${raw}"`);
  } catch {
    url = raw
      .replace(/\\u002F/gi, "/")
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/");
  }
  return url.replace(/&amp;/g, "&");
}

/** HTML 实体解码（落地页改版后 JSON 藏在 data-fn-args 属性里，&quot; 形态） */
function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * 从落地页脚本提取 window._ROUTER_DATA JSON（括号配对防嵌套截断）。
 * 2026-12 改版后变量可能无 window. 前缀（modern-inline 脚本），兼容两种书写。
 * 取不到返回 null。
 */
export function extractRouterData(html) {
  let idx = (html || "").indexOf("window._ROUTER_DATA");
  if (idx === -1) idx = (html || "").indexOf("_ROUTER_DATA =");
  if (idx === -1) return null;
  const start = html.indexOf("{", idx);
  if (start === -1) return null;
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
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 从 _ROUTER_DATA 取 video-animation-share_page 的 series_data（剧名/play_url） */
export function extractSeriesData(html) {
  const routerData = extractRouterData(html);
  const seriesData =
    routerData?.loaderData?.["video-animation-share_page"]?.pageData?.series_data;
  if (seriesData && typeof seriesData === "object") return seriesData;

  // 2026-12 改版形态：数据移入 <script data-fn-args='["video-animation-share_page",
  // "pageData", {...}]'> 属性（HTML 转义 JSON，_ROUTER_DATA 本体 pageData 为空）
  for (const m of String(html || "").matchAll(/data-fn-args="([^"]+)"/g)) {
    try {
      const arr = JSON.parse(decodeHtmlEntities(m[1]));
      if (
        Array.isArray(arr) &&
        (arr[0] === "video-animation-share_page" ||
          arr[0] === "video-list-share-ssr_page") &&
        arr[1] === "pageData" &&
        arr[2] &&
        typeof arr[2] === "object"
      ) {
        const sd = arr[2].series_data;
        if (sd && typeof sd === "object") return sd;
      }
    } catch {
      // 非目标属性或解析失败，继续
    }
  }
  return null;
}

/** 解析 URL 查询串里内嵌的 JSON 参数（zlink/schemeParams/report_params） */
function parseJsonParam(raw) {
  if (!raw) return null;
  try {
    const obj = JSON.parse(decodeURIComponent(raw));
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

const isNumericId = (v) => typeof v === "string" && /^\d{4,30}$/.test(v);

/**
 * 提取 (剧集 seriesId, 分集 chapterId)（纯函数，供单测）。
 * 优先重定向后 URL 查询串：video_series_id / series_id、vid / share_toast_vid /
 * item_id、/player/{sid}/{cid} 路径；zlink 内嵌 schemeParams JSON 与
 * report_params.content_id 兜底；再从落地页 _ROUTER_DATA 的
 * schemeParams.video_id / video_id / used_chapter_id 兜底。
 */
export function extractIds(urlStr, html = "") {
  let seriesId = "";
  let chapterId = "";

  let parsed = null;
  try {
    parsed = new URL(urlStr);
  } catch {
    parsed = null;
  }
  if (parsed) {
    const query = parsed.searchParams;
    for (const key of ["video_series_id", "series_id"]) {
      const value = (query.get(key) || "").trim();
      if (isNumericId(value)) {
        seriesId = value;
        break;
      }
    }
    for (const key of ["vid", "share_toast_vid", "item_id"]) {
      const value = (query.get(key) || "").trim();
      if (isNumericId(value)) {
        chapterId = value;
        break;
      }
    }
    const pathMatch = parsed.pathname.match(/^\/player\/(\d{4,30})(?:\/(\d{4,30}))?/);
    if (pathMatch) {
      seriesId = seriesId || pathMatch[1];
      chapterId = chapterId || pathMatch[2] || "";
    }
    // zlink 内嵌 scheme JSON（漫剧/番茄分享链常见）
    if (!(seriesId && chapterId)) {
      let schemeRaw = query.get("schemeParams") || "";
      if (!schemeRaw) {
        const zlink = query.get("zlink") || "";
        if (zlink) {
          try {
            schemeRaw =
              new URL(decodeURIComponent(zlink)).searchParams.get("schemeParams") || "";
          } catch {
            schemeRaw = "";
          }
        }
      }
      const scheme = parseJsonParam(schemeRaw);
      if (scheme) {
        const sid = String(scheme.video_id || scheme.video_series_id || "").trim();
        if (!seriesId && isNumericId(sid)) seriesId = sid;
        const vid = String(scheme.vid || scheme.share_toast_vid || "").trim();
        if (!chapterId && isNumericId(vid)) chapterId = vid;
      }
    }
    // report_params.content_id 兜底分集 id
    if (!chapterId) {
      const report = parseJsonParam(query.get("report_params"));
      const cid = String(report?.content_id || "").trim();
      if (isNumericId(cid)) chapterId = cid;
    }
  }

  if (html && !(seriesId && chapterId)) {
    // 落地页改版后 JSON 藏在 HTML 转义属性里（&quot; 形态），解码后再扫
    const scanHtml = decodeHtmlEntities(html);
    // URL 编码的 schemeParams（zlink 内嵌形态：schemeParams=%7B%22...%7D）
    const encScheme = scanHtml.match(/schemeParams=(%7B[^"&\s]*%7D)/);
    if (encScheme) {
      const scheme = parseJsonParam(encScheme[1]);
      if (scheme) {
        const sid = String(scheme.video_id || scheme.video_series_id || "").trim();
        if (!seriesId && isNumericId(sid)) seriesId = sid;
        const vid = String(scheme.vid || scheme.share_toast_vid || "").trim();
        if (!chapterId && isNumericId(vid)) chapterId = vid;
      }
    }
    // 落地页 _ROUTER_DATA 内的 schemeParams（扁平对象）
    const schemeMatch = scanHtml.match(/"schemeParams"\s*:\s*(\{[^{}]*\})/);
    if (schemeMatch) {
      const scheme = parseJsonParam(schemeMatch[1]);
      if (scheme) {
        const sid = String(scheme.video_id || scheme.video_series_id || "").trim();
        if (!seriesId && isNumericId(sid)) seriesId = sid;
        const vid = String(scheme.vid || scheme.share_toast_vid || "").trim();
        if (!chapterId && isNumericId(vid)) chapterId = vid;
      }
    }
    if (!seriesId) {
      const m = scanHtml.match(/"video_id"\s*:\s*"?(\d{4,30})"?/);
      if (m) seriesId = m[1];
    }
    if (!chapterId) {
      const m = scanHtml.match(/"used_chapter_id"\s*:\s*"?(\d{4,30})"?/);
      if (m) chapterId = m[1];
    }
  }

  return { seriesId, chapterId };
}

/**
 * 从官网详情页 HTML 抽取准确剧名、封面与 vid_list 分集令牌（纯函数，供单测）。
 * 令牌优先取 "vid_list" 数组（v2_ / v3_ 等混淆前缀也兼容），兜底全文 v1_ 形态。
 */
export function extractWebFallback(detailHtml) {
  const html = detailHtml || "";
  const title = (html.match(/"series_name"\s*:\s*"([^"]+)"/) || [])[1] || "";
  const coverRaw = (html.match(/"series_cover"\s*:\s*"(https[^"]+)"/) || [])[1] || "";

  const vidListMatch = html.match(/"vid_list"\s*:\s*\[([^\]]*)\]/);
  let scope = vidListMatch ? vidListMatch[1] : "";
  let tokens = collectTokens(scope);
  if (tokens.length === 0 && !vidListMatch) tokens = collectTokens(html);
  if (tokens.length === 0 && vidListMatch) tokens = collectTokens(html);

  return { title, cover: coverRaw ? cleanUrl(coverRaw) : "", tokens };
}

function collectTokens(text) {
  const tokens = [];
  const seen = new Set();
  for (const m of String(text || "").matchAll(/v\d+_[A-Za-z0-9_-]{8,128}/g)) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      tokens.push(m[0]);
    }
  }
  return tokens;
}

/** 官网公开兜底：详情页取令牌 + fallback-play-info 换未加密完整 MP4（免签名） */
async function fetchWebFallback(seriesId) {
  let detailHtml = "";
  try {
    const res = await fetch(`${WEB_DETAIL_URL}?series_id=${encodeURIComponent(seriesId)}`, {
      headers: WEB_HEADERS,
    });
    if (!res.ok) return null;
    detailHtml = await res.text();
  } catch {
    return null;
  }
  return extractWebFallback(detailHtml);
}

async function fetchFallbackPlay(token) {
  try {
    const res = await fetch(WEB_FALLBACK_PLAY_URL, {
      method: "POST",
      headers: { ...WEB_HEADERS, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ item_id: token }),
    });
    if (!res.ok) return "";
    const payload = await res.json();
    const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
    const url = data.main_url || data.backup_url || "";
    return isHttpUrl(url) ? url : "";
  } catch {
    return "";
  }
}

/** 取 ld+json 的 contentUrl 兜底播放地址 */
function extractContentUrl(html) {
  const m = (html || "").match(/"contentUrl"\s*:\s*"(https[^"]+)"/);
  return m ? cleanUrl(m[1]) : "";
}

/** 取 og:image 兜底封面 */
function extractOgImage(html) {
  const tagRe = /<meta\b[^>]*>/gi;
  let tag;
  while ((tag = tagRe.exec(html || ""))) {
    if (/property=["']og:image["']/i.test(tag[0])) {
      const content = tag[0].match(/content=["']([^"']*)["']/i);
      if (content) return content[1].replace(/&amp;/g, "&");
    }
  }
  return "";
}

async function fanqieParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!HOST_PATTERN.test(host)) {
    return { code: 400, msg: "链接无效：需要番茄小说 / 红果短剧分享链接" };
  }

  // 短链 302 跟随到字节跳动推广落地页
  let finalUrl = shareUrl;
  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: { "User-Agent": MOBILE_UA } });
    if (!res.ok) {
      return { code: 400, msg: `番茄/红果页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
    finalUrl = res.url || shareUrl;
  } catch (e) {
    return { code: 400, msg: `番茄/红果页面请求异常：${e.message}` };
  }

  const seriesData = extractSeriesData(html);
  let title = typeof seriesData?.title === "string" ? seriesData.title.trim() : "";
  let cover = "";
  let videoUrl =
    typeof seriesData?.play_url === "string" ? seriesData.play_url : extractContentUrl(html);
  cover = extractOgImage(html);

  const { seriesId, chapterId } = extractIds(finalUrl, html);
  const isPreview = PREVIEW_MARK.test(videoUrl);

  // 无播放地址或只有 30 秒试看时，走官网公开兜底补全
  if ((!videoUrl || isPreview) && seriesId) {
    const fallback = await fetchWebFallback(seriesId);
    if (fallback) {
      // 官网剧名更准确，优先采用
      if (fallback.title) title = fallback.title;
      if (fallback.cover) cover = fallback.cover;
      // 仅在无法定位分集（未带分集 id，默认取第一集）时置换完整直链，严禁跨集错配
      if ((!videoUrl || isPreview) && !chapterId && fallback.tokens.length > 0) {
        const fullUrl = await fetchFallbackPlay(fallback.tokens[0]);
        if (fullUrl) videoUrl = fullUrl;
      }
    }
  }

  if (!videoUrl) {
    return {
      code: 404,
      msg: "未在番茄/红果分享页中找到播放地址（可能已删除或需要登录）",
    };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "红果短剧",
      author: "",
      avatar: "",
      cover,
      type: "video",
      url: videoUrl,
      // 仍为试看片段时给出提示（官网兜底失败，沿用分享页可播链接）
      desc: PREVIEW_MARK.test(videoUrl) ? "推广落地页 30 秒试看片段" : undefined,
    },
  };
}

export default fanqieParse;
