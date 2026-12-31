/**
 * 剪映 / CapCut 解析（纯函数模块，无 HTTP 边界）
 * 由 /api/jianying 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 分支 A：剪映移动端模板分享（lv.ulikecam.com，Query 携带 template_id / item_type）：
 * 1. sign = MD5("9e2c|mplates|0||{秒级时间戳}||11ac")，POST
 *    https://lv-api.ulikecam.com/lv/v1/web/replicate/multi_get_templates
 *    （body: sdk_version/id 数组/scene=share/item_type）取 data.templates[0]；
 * 2. 模板返回的 video_url 是带「剪映」Logo 水印的 H5 预览流。字节云端转码会在
 *    MP4 头部 udta 元数据写入原始素材 vid，故 Range: bytes=0-131072 拉前 128KB
 *    用正则 vid:(v[0-9a-zA-Z]+) 提取，再 HEAD 官方无水印播放端点
 *    https://www.iesdouyin.com/aweme/v1/play/?video_id={vid}&...&watermark=0
 *    跟随 302 取 douyinvod CDN 直链；探测失败平滑降级回带水印 preview_url。
 * 分支 B：CapCut 网页协作分享（capcut.cn/share/:id，两阶段）：
 * 1. cluster_list：sign = MD5("9e2c|{接口路径末 7 位}|7||{秒级时间戳}||11ac")，
 *    body {share_id, password:""}，取 share_info_list[0].share_id 为最新版本；
 * 2. share_detail_query：body {share_id: 内层 id}，data.video 是 WASM AES
 *    切片混淆流（直接播会黑屏），优先取 normal_video 的 player_720p/480p/360p
 *    main_url 标准 MP4，降级再试 video 同名字段。
 */

import { createHash } from "node:crypto";

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const DETAIL_API = "https://lv-api.ulikecam.com/lv/v1/web/replicate/multi_get_templates";
const CAPCUT_CLUSTER_API = "https://www.capcut.cn/lv/v1/coordination/cluster_list";
const CAPCUT_DETAIL_API = "https://www.capcut.cn/lv/v1/coordination/share_detail_query";

/** md5 小写十六进制 */
export function md5Hex(str) {
  return createHash("md5").update(str, "utf8").digest("hex");
}

/**
 * 识别链接形态与目标 ID。
 * - capcut：域名含 capcut 或路径含 /share/，取 /share/{数字} 为 share_id；
 * - jianying：Query template_id / item_type（后者缺省 0）。
 */
export function extractJianyingParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { shareType: null, targetId: "", itemType: 0 };
  }
  if (parsed.hostname.toLowerCase().includes("capcut") || parsed.pathname.includes("/share/")) {
    const m = parsed.pathname.match(/\/share\/(\d+)/);
    return { shareType: "capcut", targetId: m ? m[1] : "", itemType: 0 };
  }
  const itemType = parseInt(parsed.searchParams.get("item_type") || "0", 10) || 0;
  return {
    shareType: "jianying",
    targetId: parsed.searchParams.get("template_id") || "",
    itemType,
  };
}

/** 剪映模板接口签名（pf=0） */
export function buildJianyingSign(timestamp) {
  return md5Hex(`9e2c|mplates|0||${timestamp}||11ac`);
}

/** CapCut 协作接口签名（pf=7，取接口路径末 7 位参与混淆） */
export function buildCapcutSign(timestamp, apiPath) {
  return md5Hex(`9e2c|${apiPath.slice(-7)}|7||${timestamp}||11ac`);
}

/** CapCut 媒体数据中择优直链：normal_video 优先，再 720p > 480p > 360p */
export function pickCapcutVideo(data) {
  for (const key of ["normal_video", "video"]) {
    const node = data?.[key];
    if (!node || typeof node !== "object") continue;
    for (const quality of ["player_720p", "player_480p", "player_360p"]) {
      const url = node?.[quality]?.main_url;
      if (typeof url === "string" && url) return url;
    }
  }
  return "";
}

/** CapCut 封面择优：preview_1080p > 720p > 360p */
export function pickCapcutCover(data) {
  const cover = data?.cover_image;
  if (!cover || typeof cover !== "object") return "";
  return (
    cover.preview_1080p_url || cover.preview_720p_url || cover.preview_360p_url || ""
  );
}

/** 从 MP4 头部字节中提取字节云转码注入的原始素材 vid */
export function findVid(text) {
  const m = /vid:(v[0-9a-zA-Z]+)/.exec(text || "");
  return m ? m[1] : "";
}

/**
 * 从带水印预览流反解官方无水印直链（失败降级回 preview_url）。
 * 1. Range 请求前 128KB 提取 vid；2. HEAD 无水印端点读 302 Location。
 */
export async function resolveUnwatermarkedUrl(previewUrl) {
  if (!previewUrl || typeof previewUrl !== "string") return previewUrl;
  try {
    const head = await fetch(previewUrl, {
      headers: { Range: "bytes=0-131072", "User-Agent": DESKTOP_UA },
    });
    if (head.ok) {
      const buf = await head.arrayBuffer();
      const vid = findVid(new TextDecoder("latin1").decode(buf));
      if (vid) {
        const playUrl =
          "https://www.iesdouyin.com/aweme/v1/play/" +
          `?video_id=${vid}&ratio=default&line=0&is_play_url=1&watermark=0&source=PackSourceEnum_PUBLISH`;
        const redirect = await fetch(playUrl, {
          method: "HEAD",
          redirect: "manual",
          headers: { "User-Agent": DESKTOP_UA },
        });
        const location = redirect.headers.get("Location");
        if (redirect.status === 301 || redirect.status === 302) {
          if (location) return location;
        }
        return playUrl;
      }
    }
  } catch {
    /* 探测失败沿用预览流，保证可用性 */
  }
  return previewUrl;
}

async function fetchCapcutShare(targetId, pageUrl) {
  const timestamp = Math.floor(Date.now() / 1000);
  let innerShareId = targetId;

  // 阶段 1：cluster 版本聚合（失败时按原 share_id 继续查询详情）
  try {
    const res = await fetch(CAPCUT_CLUSTER_API, {
      method: "POST",
      headers: capcutHeaders(timestamp, "/lv/v1/coordination/cluster_list", pageUrl),
      body: JSON.stringify({ share_id: targetId, password: "" }),
    });
    if (res.ok) {
      const json = await res.json();
      const shareList = json?.data?.share_info_list;
      if (Array.isArray(shareList) && shareList[0]?.share_id) {
        innerShareId = shareList[0].share_id;
      }
    }
  } catch {
    /* 聚合查询失败按原 share_id 继续 */
  }

  // 阶段 2：媒体详情，取未加密的 normal_video 纯净流
  const res = await fetch(CAPCUT_DETAIL_API, {
    method: "POST",
    headers: capcutHeaders(timestamp, "/lv/v1/coordination/share_detail_query", pageUrl),
    body: JSON.stringify({ share_id: innerShareId }),
  });
  if (!res.ok) return null;
  let json;
  try {
    json = await res.json();
  } catch {
    return null;
  }
  const data = json?.data;
  if (!data || typeof data !== "object") return null;
  return data;
}

function capcutHeaders(timestamp, apiPath, pageUrl) {
  return {
    sign: buildCapcutSign(timestamp, apiPath),
    "device-time": String(timestamp),
    pf: "7",
    "sign-ver": "1",
    "User-Agent": DESKTOP_UA,
    "Content-Type": "application/json",
    Origin: "https://www.capcut.cn",
    Referer: pageUrl,
  };
}

async function jianyingParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)ulikecam\.com$/.test(host) && !/(^|\.)capcut\.cn$/.test(host)) {
    return { code: 400, msg: "链接无效：需要剪映或 CapCut 分享链接" };
  }

  const { shareType, targetId, itemType } = extractJianyingParams(shareUrl);
  if (!targetId) {
    return { code: 400, msg: "无法从链接中提取模板/分享 ID" };
  }

  if (shareType === "capcut") {
    return parseCapcut(targetId, shareUrl);
  }
  return parseJianyingTemplate(targetId, itemType);
}

/** 分支 B：CapCut 网页协作分享 */
async function parseCapcut(targetId, pageUrl) {
  let data;
  try {
    data = await fetchCapcutShare(targetId, pageUrl);
  } catch {
    data = null;
  }
  if (!data) {
    return { code: 404, msg: "CapCut 分享不存在或接口返回为空（可能已删除）" };
  }

  const videoUrl = pickCapcutVideo(data);
  if (!videoUrl) {
    return { code: 404, msg: "CapCut 内容中未找到可下载的视频" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: data.file_name || data.share_name || "CapCut视频",
      author: typeof data.uploader_name === "string" ? data.uploader_name : "",
      avatar: "",
      cover: pickCapcutCover(data),
      type: "video",
      url: videoUrl,
    },
  };
}

/** 分支 A：剪映移动端模板分享 */
async function parseJianyingTemplate(targetId, itemType) {
  const timestamp = Math.floor(Date.now() / 1000);
  let json;
  try {
    const res = await fetch(DETAIL_API, {
      method: "POST",
      headers: {
        sign: buildJianyingSign(timestamp),
        pf: "0",
        "sign-ver": "1",
        "device-time": String(timestamp),
        "User-Agent": DESKTOP_UA,
        "Content-Type": "application/json",
        Origin: "https://lv.ulikecam.com",
        Referer: "https://lv.ulikecam.com/",
      },
      body: JSON.stringify({
        sdk_version: "100.0.0",
        id: [targetId],
        scene: "share",
        item_type: itemType,
      }),
    });
    if (!res.ok) {
      return { code: 404, msg: `剪映模板接口请求失败（HTTP ${res.status}）` };
    }
    json = await res.json();
  } catch (e) {
    return { code: 400, msg: `剪映模板接口请求异常：${e.message}` };
  }

  const templates = json?.data?.templates;
  if (!Array.isArray(templates) || !templates[0] || typeof templates[0] !== "object") {
    return { code: 404, msg: "剪映模板不存在或已下架" };
  }
  const template = templates[0];

  // 带水印预览流 → 反解官方无水印直链（失败降级）
  const previewUrl = typeof template.video_url === "string" ? template.video_url : "";
  const videoUrl = previewUrl ? await resolveUnwatermarkedUrl(previewUrl) : "";

  const images = Array.isArray(template.images)
    ? template.images.filter((u) => typeof u === "string" && u)
    : [];
  if (!videoUrl && images.length === 0) {
    return { code: 404, msg: "剪映模板中未找到可下载的媒体" };
  }

  const author = template.author || {};
  const awemeInfo = author.aweme_info || {};
  const music = template.music_info || {};

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: template.title || template.short_title || "剪映模板",
      desc: typeof template.description === "string" ? template.description : undefined,
      author:
        author.name || author.nickname || awemeInfo.name || "",
      avatar:
        author.avatar || author.avatar_url || awemeInfo.avatar_url || "",
      cover: template.cover_url || template.cover || images[0] || "",
      type: videoUrl ? "video" : "image",
      url: videoUrl || images[0],
      images: !videoUrl && images.length > 0 ? images : undefined,
      audioUrl: typeof music.play_url === "string" && music.play_url ? music.play_url : undefined,
    },
  };
}

export default jianyingParse;
