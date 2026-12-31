/**
 * 央视解析（纯函数模块，无 HTTP 边界）
 * 由 /api/cctv 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档，免 Cookie）：
 * 1. 支持央视电视点播体系：tv.cctv.com 节目页（*.shtml）与
 *    tv.cctv.cn 短链/手机端页；
 * 2. 页面内提取 32 位 hex 的视频全局标识（guid / pid JS 变量兜底正则）；
 * 3. 请求 CNTV 视频调度接口
 *    https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid={pid}
 *    提取 hls_url（官方多码率 HLS）、title、image、column。
 *
 * 注意：返回的是官方 HLS（.m3u8）流地址——电视点播体系不提供 MP4 直链，
 * 播放器需支持 HLS（VLC / 支持 hls 的播放器）。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA };

/** 页面内提取 CNTV 视频全局标识（32 位 hex：guid/pid JS 变量，兜底全文扫描） */
export function extractPid(html) {
  const varM = html.match(
    /(?:var\s+)?(?:guid|pid|videoGuid|videoId2)\s*[:=]\s*["']([0-9a-f]{32})["']/i
  );
  if (varM) return varM[1];
  // 兜底：全文第一个 32 位 hex（节目页里通常唯一）
  const loose = html.match(/\b([0-9a-f]{32})\b/);
  return loose ? loose[1] : "";
}

/** CNTV 调度接口响应 → { title, cover, hlsUrl, column } */
export function parseVdnResponse(json) {
  const data = json?.data ?? json;
  const hlsUrl = data?.hls_url || data?.hlsUrl || "";
  if (!hlsUrl) return null;
  return {
    title: data?.title || "",
    cover: data?.image || "",
    hlsUrl,
    column: data?.column?.name || data?.column || "",
  };
}

function isCctvUrl(shareUrl) {
  try {
    const host = new URL(shareUrl).hostname.toLowerCase();
    return host === "tv.cctv.com" || host.endsWith(".tv.cctv.com") || host === "tv.cctv.cn" || host.endsWith(".tv.cctv.cn");
  } catch {
    return false;
  }
}

async function cctvParse(shareUrl) {
  if (typeof shareUrl !== "string" || !isCctvUrl(shareUrl)) {
    return { code: 400, msg: "链接无效：需要央视网 tv.cctv.com / tv.cctv.cn 的节目页链接" };
  }

  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `央视页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `央视页面请求异常：${e.message}` };
  }

  const pid = extractPid(html);
  if (!pid) {
    return { code: 404, msg: "未在央视页面中找到视频标识（可能不是点播节目页）" };
  }

  let vdn;
  try {
    const res = await fetch(
      `https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid=${pid}`,
      { headers: UA_HEADERS }
    );
    if (!res.ok) {
      return { code: 400, msg: `CNTV 调度接口请求失败（HTTP ${res.status}）` };
    }
    vdn = await res.json();
  } catch (e) {
    return { code: 400, msg: `CNTV 调度接口请求异常：${e.message}` };
  }

  const info = parseVdnResponse(vdn);
  if (!info) {
    return { code: 404, msg: "CNTV 调度接口未返回播放地址（节目可能已下线）" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: info.title || "央视节目",
      author: info.column,
      cover: info.cover,
      type: "video",
      // 官方 HLS 多码率流（电视点播体系无 MP4 直链）
      url: info.hlsUrl,
      hlsUrl: info.hlsUrl,
    },
  };
}

export default cctvParse;
