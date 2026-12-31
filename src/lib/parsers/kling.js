/**
 * 可灵 AI（快手 Kling）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/kling 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档，免 Cookie）：
 * 1. 分享链接形态：
 *    - 落地页 https://klingai-share.kuaishou.com/h5-app/share?work_id=...&creative_type=WORK
 *    - 主站   https://klingai.com/h5-app/share?creative_id=...（含 www.klingai.com）
 *    - 新版参数为 creative_id，旧版为 work_id，二者做 fallback 兼容；
 *      也支持直接传入纯数字作品 ID；
 * 2. 携带 creativeId / creativeType 请求公开查询接口
 *    GET https://klingai-share.kuaishou.com/app/creatives/query，
 *    需移动端 UA 与 Referer（https://klingai-share.kuaishou.com/）；
 * 3. 返回 JSON 中取视频：data.playUrl → data.resource.resource →
 *    data.works[0].resource.url（resource 字段是 {resource: "直链"} 包装，
 *    且串内可能带被转义的 "/");封面取 cover / firstFrame 同构包装；
 *    标题取 introduction / prompt / title。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const DETAIL_API = "https://klingai-share.kuaishou.com/app/creatives/query";

const REQUEST_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh",
  Referer: "https://klingai-share.kuaishou.com/",
};

/** 从链接（或纯数字 ID）中提取 creativeId 与 creativeType，失败返回空 ID */
export function extractCreative(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { creativeId: "", creativeType: "" };

  // 纯数字 ID 直接视为 creative_id
  if (/^\d+$/.test(raw)) return { creativeId: raw, creativeType: "WORK" };

  if (!/^https?:\/\//i.test(raw)) return { creativeId: "", creativeType: "" };

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { creativeId: "", creativeType: "" };
  }
  const creativeId =
    parsed.searchParams.get("creative_id") ||
    parsed.searchParams.get("work_id") ||
    "";
  const creativeType = parsed.searchParams.get("creative_type") || "WORK";
  return { creativeId, creativeType };
}

/** resource 包装对象（{resource: "https://..."}）→ 直链，去除串内转义的斜杠 */
export function resourceUrl(value) {
  if (value && typeof value === "object" && typeof value.resource === "string") {
    return value.resource.replace(/\\\//g, "/");
  }
  return "";
}

/** 依次从 playUrl / data.resource / works[0].resource 取视频无水印直链 */
export function extractVideoUrl(data) {
  if (!data || typeof data !== "object") return "";
  const direct = typeof data.playUrl === "string" ? data.playUrl : "";
  if (direct) return direct;

  const fromResource = resourceUrl(data.resource);
  if (fromResource) return fromResource;

  const works = Array.isArray(data.works) ? data.works : [];
  for (const work of works) {
    const url = resourceUrl(work?.resource);
    if (url) return url;
  }
  return "";
}

/** 依次从 cover / firstFrame / works[0].resource.coverUrl 取封面 */
export function extractCoverUrl(data) {
  if (!data || typeof data !== "object") return "";
  const fromCover = resourceUrl(data.cover) || resourceUrl(data.firstFrame);
  if (fromCover) return fromCover;

  const works = Array.isArray(data.works) ? data.works : [];
  for (const work of works) {
    const url =
      resourceUrl(work?.resource?.coverUrl) ||
      resourceUrl(work?.resource?.cover) ||
      resourceUrl(work?.cover);
    if (url) return url;
  }
  return "";
}

/** 标题兜底链：introduction → prompt → title → 固定文案 */
export function extractTitle(data) {
  if (!data || typeof data !== "object") return "可灵AI 作品";
  const candidate =
    (typeof data.introduction === "string" && data.introduction) ||
    (typeof data.prompt === "string" && data.prompt) ||
    (typeof data.title === "string" && data.title) ||
    "";
  return candidate || "可灵AI 作品";
}

async function klingParse(shareUrl) {
  const { creativeId, creativeType } = extractCreative(shareUrl);
  if (!creativeId) {
    return { code: 400, msg: "链接无效：无法从可灵分享链接中提取作品 ID" };
  }

  let payload;
  try {
    const query = new URLSearchParams({
      creativeId,
      creativeType,
    }).toString();
    const res = await fetch(`${DETAIL_API}?${query}`, {
      headers: REQUEST_HEADERS,
    });
    if (!res.ok) {
      return { code: 404, msg: `可灵接口请求失败（HTTP ${res.status}）` };
    }
    payload = await res.json();
  } catch (e) {
    return { code: 400, msg: `可灵接口请求异常：${e.message}` };
  }

  const data =
    payload && payload.status === 200 && payload.result === 1 && payload.data
      ? payload.data
      : null;
  if (!data || typeof data !== "object") {
    return { code: 404, msg: "可灵作品不存在或已下架" };
  }

  const videoUrl = extractVideoUrl(data);
  if (!videoUrl) {
    return { code: 404, msg: "可灵作品中未找到可下载的视频" };
  }

  const profile =
    data.userProfile && typeof data.userProfile === "object"
      ? data.userProfile
      : {};

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: extractTitle(data),
      desc: typeof data.description === "string" ? data.description : "",
      author: typeof profile.userName === "string" ? profile.userName : "",
      avatar: resourceUrl(profile.avatar) || "",
      cover: extractCoverUrl(data),
      type: "video",
      url: videoUrl,
    },
  };
}

export default klingParse;
