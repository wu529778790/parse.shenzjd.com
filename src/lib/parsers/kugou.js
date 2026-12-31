/**
 * 酷狗音乐解析（纯函数模块，无 HTTP 边界）
 * 由 /api/kugou 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. MV：m.kugou.com/mv/?hash={hash}、m3ws.kugou.com/mv/、t1.kugou.com 短链、
 *    PC 端 /mvweb/html/mv_{hash}.html → 移动端公开接口 m3ws.kugou.com
 *    /api/v1/mv/infov2，参数按 key 排序 + 首尾盐 NVPh5oo7… 做 MD5 签名，
 *    mvdata 里按 SQ/RQ/LE/SD 清晰度取 downurl；
 * 2. 歌曲：share/song.html?chain={chain}（兼容 PC 重定向形态）→
 *    页面 var phpParam JSON → song_info.data：songName、album_img（{size}
 *    占位替换 400）、authors、url（仅 pay_type 为免费时作为完整音频直链）。
 */

import crypto from "node:crypto";
import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const MV_API_URL = "https://m3ws.kugou.com/api/v1/mv/infov2";
const SIGNATURE_SALT = "NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt";
const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA, Referer: "https://m.kugou.com/" };

const isHttpUrl = (v) => typeof v === "string" && v.startsWith("http");
const replaceSize = (cover) =>
  typeof cover === "string" ? cover.replace(/\{size\}/g, "400") : cover;

/** 识别媒体类型与 ID：MV hash 或歌曲 chain */
export function detectMedia(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { type: null, id: "" };
  }
  const path = parsed.pathname;
  const desktopMv = path.match(/\/mvweb\/html\/mv_([0-9a-f]{32})\.html/i);
  if (desktopMv) return { type: "mv", id: desktopMv[1] };
  if (path.toLowerCase().includes("/mv")) {
    return { type: "mv", id: parsed.searchParams.get("hash") || "" };
  }
  const pathChain = path.match(/\/share\/([a-zA-Z0-9_-]+)\.html/);
  if (pathChain && !["song", "default", "index"].includes(pathChain[1].toLowerCase())) {
    return { type: "song", id: pathChain[1] };
  }
  const chain = parsed.searchParams.get("chain") || "";
  if (path.toLowerCase().includes("/share/song") || path.toLowerCase().includes("/share/default") || path.toLowerCase().includes("/song")) {
    return { type: "song", id: chain };
  }
  if (chain) return { type: "song", id: chain };
  return { type: null, id: "" };
}

/** infov2 接口参数 + MD5 签名（salt + 排序后 k=v 拼接 + salt） */
export function buildMvSignedParams(hash, timestampMs) {
  const params = {
    cmd: "100",
    hash,
    ext: "mp4",
    ismp3: "1",
    ssl: "1",
    srcappid: "2919",
    clientver: "20000",
    clienttime: timestampMs,
    mid: timestampMs,
    uuid: timestampMs,
    dfid: "-",
  };
  const sorted = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("");
  params.signature = crypto
    .createHash("md5")
    .update(`${SIGNATURE_SALT}${sorted}${SIGNATURE_SALT}`)
    .digest("hex");
  return params;
}

/** mvdata → 按 SQ/RQ/LE/SD 顺序取直链 */
export function extractMvStreams(mvdata) {
  const streams = [];
  for (const key of ["sq", "rq", "le", "sd"]) {
    const item = mvdata?.[key];
    if (!item || typeof item !== "object") continue;
    const candidates = [item.downurl, ...(Array.isArray(item.backupdownurl) ? item.backupdownurl : [])];
    const url = candidates.find(isHttpUrl);
    if (url) streams.push(url);
  }
  return streams;
}

async function parseMv(hash) {
  const timestamp = String(Date.now());
  const params = buildMvSignedParams(hash, timestamp);
  const res = await fetch(`${MV_API_URL}?${new URLSearchParams(params)}`, {
    headers: UA_HEADERS,
  });
  if (!res.ok) {
    return { code: 400, msg: `酷狗 MV 接口请求失败（HTTP ${res.status}）` };
  }
  const payload = await res.json();
  if (!payload || typeof payload !== "object" || (payload.errcode !== undefined && payload.errcode !== 0)) {
    return { code: 404, msg: "酷狗 MV 接口未返回数据（MV 可能已下线）" };
  }
  const videos = extractMvStreams(payload.mvdata || {});
  if (videos.length === 0) {
    return { code: 404, msg: "酷狗 MV 未返回可播放地址" };
  }
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: payload.songname || "酷狗 MV",
      author: payload.singer || "",
      authorId: String(payload.id || ""),
      cover: replaceSize(payload.mvicon) || "",
      type: "video",
      url: videos[0],
      videos: videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u })),
    },
  };
}

/** phpParam JSON → 歌曲数据（付费/试听不返回音频直链） */
export function parsePhpParam(html) {
  const m = (html || "").match(/var\s+phpParam\s*=\s*(\{[\s\S]*?\});/);
  if (!m) return null;
  try {
    const payload = JSON.parse(m[1]);
    const data = payload?.song_info?.data || {};
    const authors = Array.isArray(data.authors) && data.authors[0] ? data.authors[0] : null;
    // error 存在或 pay_type 非免费（0）时不能当作完整音频
    const paid = Boolean(data.error) || (data.pay_type !== undefined && data.pay_type !== 0 && data.pay_type !== "0");
    return {
      title: data.songName || data.fileName || "",
      cover: replaceSize(data.album_img || data.imgUrl) || "",
      author: authors?.author_name || authors?.name || data.singerName || "",
      authorId: String(authors?.author_id || authors?.id || ""),
      avatar: replaceSize(authors?.avatar) || "",
      audioUrl: !paid && isHttpUrl(data.url) ? data.url : "",
    };
  } catch {
    return null;
  }
}

/** dataFromSmarty 兜底（部分分享页形态） */
export function parseSmartyData(html) {
  const m = (html || "").match(/var\s+dataFromSmarty\s*=\s*(\[.*?\]);/);
  if (!m) return null;
  try {
    const list = JSON.parse(m[1]);
    const item = list?.[0];
    if (!item || typeof item !== "object") return null;
    return {
      title: item.song_name || item.audio_name || "",
      author: item.author_name || "",
      authorId: String(item.author_id || ""),
    };
  } catch {
    return null;
  }
}

async function parseSongPage(chain, shareUrl) {
  const target = chain
    ? `https://m.kugou.com/share/song.html?chain=${encodeURIComponent(chain)}`
    : shareUrl;

  let html = "";
  try {
    const res = await fetch(target, { headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `酷狗歌曲分享页请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `酷狗歌曲分享页请求异常：${e.message}` };
  }

  const song = parsePhpParam(html);
  if (song) {
    if (!song.audioUrl) {
      return {
        code: 404,
        msg: "该歌曲为付费/试听内容或已下架，无法获取完整音频",
      };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: song.title || "酷狗歌曲",
        author: song.author,
        authorId: song.authorId,
        avatar: song.avatar,
        cover: song.cover,
        type: "music",
        name: song.title || "酷狗歌曲",
        url: song.audioUrl,
        audioUrl: song.audioUrl,
      },
    };
  }

  const smarty = parseSmartyData(html);
  if (smarty && (smarty.title || smarty.author)) {
    // Smarty 形态通常只有元数据，无直链
    return {
      code: 404,
      msg: "酷狗分享页未提供音频直链（该歌曲可能为付费内容）",
      data: { title: smarty.title, author: smarty.author },
    };
  }

  return { code: 404, msg: "酷狗歌曲分享页中未找到歌曲数据（链接可能已失效）" };
}

async function kugouParse(shareUrl) {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const host = url.hostname.toLowerCase();
  if (!/(^|\.)kugou\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要酷狗音乐分享链接" };
  }

  const media = detectMedia(shareUrl);
  if (media.type === "mv" && media.id) {
    return parseMv(media.id);
  }
  if (media.type === "song") {
    return parseSongPage(media.id, shareUrl);
  }
  return { code: 400, msg: "无法识别酷狗链接中的 MV 或歌曲标识" };
}

export default kugouParse;
