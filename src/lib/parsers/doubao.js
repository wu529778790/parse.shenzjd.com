/**
 * 豆包 AI（doubao.com）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/doubao 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档）：
 * 1. 链接形态与路由分发：
 *    - 短链 aka.doubaocdn.com/s/xxx → 302 跟随，若落到 CDN 直链（mp4/m4a/mp3）
 *      直接返回，否则按落地页 URL 重新分发；
 *    - 独立视频分享 /video-sharing?share_id=&video_id=
 *    - AI 音乐分享 /music-sharing?vid=
 *    - 对话/线程分享 /thread/xxx 或 /chat/xxx
 * 2. 视频无水印原画（FPLAY 加密流）：
 *    POST /alice/resource/get_video_model {"params":[{"uri": vid}]} 拿到
 *    video_model（JSON 字符串，含 fallback_api），改写 fallback_api query
 *    （去 logo_type/force_fids，注入 force_fids=base64("original") + codec_type=5，
 *    再兜底 codec_type=1）请求拿到 video_info.data.key_seed 与 video_list，
 *    对 main_url/backup_url_1 做 FPLAY 解密得到 1080P 无水印直链；
 * 3. FPLAY 解密：密文为 base64url 的「4 字节丢弃头 + AES-128-CBC 密文」；
 *    密钥派生：sha512(base64url 解码的 key_seed) + base64 解码的固定盐值
 *    再 sha512，前 16 字节为 Key、16-32 字节为 IV，解密后去 PKCS7 Padding；
 * 4. 视频降级：配置 DOUBAO_COOKIE 时可走
 *    POST /samantha/media/get_play_info {"key": vid} 拿 original_media_info
 *    .main_url；未登录请求会报 login invalid；两者都失败时走公开分享接口
 *    POST /creativity/share/get_video_share_info（服务端硬压水印的预览切片）；
 * 5. 音乐分享：优先 get_video_model，配置 Cookie 时再走 get_play_info，
 *    media_type==='audio' 时按音频（type=music）输出；
 * 6. 对话分享：提取页面 script[data-fn-args] 注入的 JSON 负载（含
 *    data-fn-name="r" 的 router 载荷，嵌套字符串需二次 JSON 展开），
 *    递归收集 creation 实体：image.image_ori_raw 为免登录无水印原图，
 *    video.vid 走第 2 步链路；标题取首个 title 字符串，正文取 message content。
 *
 * 环境变量 DOUBAO_COOKIE：豆包登录态 Cookie（至少含 sessionid_ss），
 * 仅用于无水印原画接口（get_video_model / get_play_info）；图片、对话正文
 * 与分享接口降级链路不需要 Cookie。
 */

import crypto from "node:crypto";

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const GET_VIDEO_MODEL_API = "https://www.doubao.com/alice/resource/get_video_model";
const PLAY_INFO_API = "https://www.doubao.com/samantha/media/get_play_info";
const SHARE_API = "https://www.doubao.com/creativity/share/get_video_share_info";

// FPLAY KDF 固定盐值（逆向自豆包 web 端播放凭证）
const FPLAY_KDF_SALT =
  "TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==";

const SAMANTHA_PARAMS = {
  version_code: "20800",
  language: "zh-CN",
  device_platform: "web",
  aid: "497858",
  real_aid: "497858",
  pkg_type: "release_version",
  samantha_web: "1",
  "use-olympus-account": "1",
};

// fallback_api 改写候选：优先 original fid + codec 5（原画），兜底 codec 1
const FALLBACK_CANDIDATES = [
  {
    force_fids: Buffer.from("original").toString("base64"),
    codec_type: "5",
  },
  { codec_type: "1" },
];

function b64Decode(value) {
  return Buffer.from(
    String(value).replace(/-/g, "+").replace(/_/g, "/"),
    "base64"
  );
}

function unescapeHtml(text) {
  return String(text)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function buildHeaders(cookie, referer) {
  const headers = {
    "User-Agent": DESKTOP_UA,
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    Origin: "https://www.doubao.com",
  };
  if (referer) headers.Referer = referer;
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function postJson(url, body, headers) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) return null;
  try {
    const json = await res.json();
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

/** 识别豆包链接路由类型：short 短链 / video 视频分享 / music 音乐分享 / thread 对话 */
export function detectRoute(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { type: null };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "aka.doubaocdn.com") return { type: "short" };
  if (!/(^|\.)doubao\.com$/.test(host)) return { type: null };
  const path = parsed.pathname.toLowerCase();
  if (path.includes("/video-sharing")) {
    return {
      type: "video",
      shareId: parsed.searchParams.get("share_id") || "",
      videoId: parsed.searchParams.get("video_id") || "",
    };
  }
  if (path.includes("/music-sharing")) {
    return {
      type: "music",
      vid: parsed.searchParams.get("vid") || parsed.searchParams.get("video_id") || "",
    };
  }
  if (path.includes("/thread/") || path.includes("/chat/")) {
    return { type: "thread" };
  }
  return { type: null };
}

/** FPLAY 密钥派生：sha512(key_seed) + 盐值再 sha512，前 16 字节 Key、16-32 字节 IV */
export function deriveFplayKey(keySeed) {
  const seed = b64Decode(keySeed);
  const salt = Buffer.from(FPLAY_KDF_SALT, "base64");
  const firstHash = crypto.createHash("sha512").update(seed).digest();
  const derived = crypto
    .createHash("sha512")
    .update(Buffer.concat([firstHash, salt]))
    .digest();
  return { key: derived.subarray(0, 16), iv: derived.subarray(16, 32) };
}

/** FPLAY 播放凭证解密：base64url(4 字节丢弃头 + AES-128-CBC 密文) → 明文直链 */
export function decipherFplayUrl(urlRaw, keySeed) {
  if (!urlRaw || !keySeed) return "";
  try {
    const encrypted = b64Decode(urlRaw);
    if (encrypted.length <= 4) return "";
    const { key, iv } = deriveFplayKey(keySeed);
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
    const decrypted = Buffer.concat([
      decipher.update(encrypted.subarray(4)),
      decipher.final(),
    ]);
    return decrypted.toString("utf8").trim();
  } catch {
    return "";
  }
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

/** 页面 script[data-fn-args] JSON 负载提取（含 data-fn-name="r" 的 router 载荷） */
export function extractScriptPayloads(html) {
  const roots = [];
  const text = typeof html === "string" ? html : "";
  const re = /<script[^>]*\bdata-fn-args="([^"]*)"[^>]*>/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    try {
      roots.push(expandJsonStrings(JSON.parse(unescapeHtml(match[1]))));
    } catch {
      // 非法负载跳过
    }
  }
  return roots;
}

/** 线程页 message.content 经两层 HTML/JSON 转义，递归把 JSON 字符串展开为对象 */
export function expandJsonStrings(value) {
  if (Array.isArray(value)) return value.map(expandJsonStrings);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = expandJsonStrings(child);
    }
    return out;
  }
  if (typeof value === "string") {
    const stripped = unescapeHtml(value);
    const trimmed = stripped.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return expandJsonStrings(JSON.parse(trimmed));
      } catch {
        // 非 JSON 字符串保留原文
      }
    }
    return stripped;
  }
  return value;
}

/** 递归收集 JSON 树中挂在 creation 键下的实体（视频/图像生成结果） */
export function findCreations(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) findCreations(item, found);
    return found;
  }
  if (!value || typeof value !== "object") return found;
  for (const [key, child] of Object.entries(value)) {
    if (key === "creation" && child && typeof child === "object" && !Array.isArray(child)) {
      found.push(child);
    }
    findCreations(child, found);
  }
  return found;
}

/** creation 实体 → 免登录原图（image_ori_raw 优先）、视频 vid 列表与封面 */
export function extractCreationMedia(creations) {
  const images = [];
  const vids = [];
  const posters = [];
  const pickStr = (...candidates) =>
    candidates.find((v) => typeof v === "string" && v.startsWith("http")) || "";

  for (const creation of creations || []) {
    if (!creation || typeof creation !== "object") continue;

    const imageObjs = [];
    if (creation.image && typeof creation.image === "object") {
      imageObjs.push(creation.image);
    }
    if (Array.isArray(creation.image_list)) {
      imageObjs.push(
        ...creation.image_list.filter((img) => img && typeof img === "object")
      );
    }
    for (const img of imageObjs) {
      const url = pickStr(img.image_ori_raw, img.image_ori, img.image_url, img.url);
      if (url && !images.includes(url)) images.push(url);
    }

    const video = creation.video;
    if (video && typeof video === "object") {
      const vid =
        typeof video.vid === "string" && video.vid ? video.vid : video.video_id;
      if (vid && !vids.includes(vid)) vids.push(vid);
      const poster = pickStr(
        video.poster_url,
        video.cover && video.cover.url,
        video.poster && video.poster.url
      );
      if (poster) posters.push(poster);
    }
  }
  return { images, vids, posters };
}

/** 深度优先取树中首个指定键的字符串值（线程标题用） */
export function findFirstString(value, key) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstString(item, key);
      if (found) return found;
    }
    return "";
  }
  if (!value || typeof value !== "object") return "";
  for (const [k, v] of Object.entries(value)) {
    if (k === key && typeof v === "string" && v) return v;
    const found = findFirstString(v, key);
    if (found) return found;
  }
  return "";
}

/** 递归收集 message content 文本（对话正文，最多 5 条） */
export function extractThreadText(value, collected = []) {
  if (collected.length >= 5 || !value || typeof value !== "object") return collected;
  if (Array.isArray(value)) {
    for (const item of value) {
      extractThreadText(item, collected);
      if (collected.length >= 5) break;
    }
    return collected;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === "content" && typeof v === "string") {
      const text = v.trim();
      if (text && !/^[{[]/.test(text) && !collected.includes(text)) {
        collected.push(text);
      }
    } else {
      extractThreadText(v, collected);
    }
    if (collected.length >= 5) break;
  }
  return collected;
}

/** fallback_api 改写请求 + FPLAY 解密 → 无水印直链列表 */
async function fetchFallbackVideoUrls(fallbackApi) {
  const urls = [];
  let parsed;
  try {
    parsed = new URL(fallbackApi);
  } catch {
    return urls;
  }
  for (const candidate of FALLBACK_CANDIDATES) {
    try {
      const query = new URLSearchParams(parsed.search);
      query.delete("logo_type");
      query.delete("force_fids");
      for (const [key, value] of Object.entries(candidate)) query.set(key, value);
      const target = `${parsed.origin}${parsed.pathname}?${query.toString()}`;
      const res = await fetch(target, {
        headers: { "User-Agent": DESKTOP_UA, Referer: "https://www.doubao.com/" },
      });
      if (!res.ok) continue;
      const json = await res.json();
      const infoData = json?.video_info?.data || {};
      const keySeed = infoData.key_seed;
      if (!keySeed) continue;
      for (const vInfo of Object.values(infoData.video_list || {})) {
        for (const key of ["main_url", "backup_url_1"]) {
          const raw = vInfo?.[key];
          if (typeof raw !== "string" || !raw) continue;
          const decrypted = decipherFplayUrl(raw, keySeed);
          if (decrypted && !urls.includes(decrypted)) urls.push(decrypted);
        }
      }
      if (urls.length > 0) return urls;
    } catch {
      // 该候选失败则尝试下一个
    }
  }
  return urls;
}

/** 通过 vid 调 get_video_model + FPLAY 解密拿无水印原画（免 Cookie 可试） */
async function fetchVideoModelUrls(vid, headers) {
  if (!vid) return { urls: [], poster: "" };
  try {
    const payload = await postJson(
      GET_VIDEO_MODEL_API,
      { params: [{ uri: vid }] },
      headers
    );
    const result =
      payload && payload.code === 0 && Array.isArray(payload.data?.results)
        ? payload.data.results[0]
        : null;
    if (result) {
      const vRes = result.video_model_result || {};
      let vModel = vRes.video_model;
      if (typeof vModel === "string") {
        try {
          vModel = JSON.parse(vModel);
        } catch {
          vModel = null;
        }
      }
      const poster = result.video_url_result?.poster_url || vModel?.poster_url || "";
      if (vModel && typeof vModel.fallback_api === "string" && vModel.fallback_api) {
        const urls = await fetchFallbackVideoUrls(vModel.fallback_api);
        if (urls.length > 0) return { urls, poster };
      }
    }
  } catch {
    // 降级到其它链路
  }
  return { urls: [], poster: "" };
}

/** get_play_info（需 Cookie）：original_media_info.main_url 为原画直链 */
async function fetchPlayInfo(vid, headers) {
  if (!vid) return null;
  try {
    const query = new URLSearchParams(SAMANTHA_PARAMS).toString();
    const payload = await postJson(`${PLAY_INFO_API}?${query}`, { key: vid }, headers);
    if (payload && payload.code === 0 && payload.data && typeof payload.data === "object") {
      const data = payload.data;
      const raw = data.original_media_info?.main_url;
      return {
        url: sanitizeVideoUrl(typeof raw === "string" ? raw : ""),
        poster: typeof data.poster_url === "string" ? data.poster_url : "",
        mediaType: data.media_type === "audio" ? "audio" : "video",
      };
    }
  } catch {
    // 降级
  }
  return null;
}

/** 独立视频分享：无水印链路 + 公开分享接口元数据（带水印预览降级） */
async function parseVideoSharing(shareUrl, cookie) {
  let parsed;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const shareId = parsed.searchParams.get("share_id") || "";
  const videoId = parsed.searchParams.get("video_id") || "";
  if (!shareId || !videoId) {
    return { code: 400, msg: "链接无效：豆包视频分享缺少 share_id 或 video_id" };
  }

  const headers = buildHeaders(cookie, shareUrl);
  const model = await fetchVideoModelUrls(videoId, headers);
  let play = null;
  if (model.urls.length === 0 && cookie) {
    play = await fetchPlayInfo(videoId, headers);
  }

  const share = await postJson(
    `${SHARE_API}?${new URLSearchParams(SAMANTHA_PARAMS).toString()}`,
    { share_id: shareId, vid: videoId, creation_id: "" },
    headers
  );
  const shareData =
    share && share.code === 0 && share.data && typeof share.data === "object"
      ? share.data
      : null;
  const playInfo = shareData?.play_info || {};
  const shareMain = sanitizeVideoUrl(playInfo.main || playInfo.backup || "");

  const url = model.urls[0] || (play && play.url) || shareMain || "";
  if (!url) {
    if (!shareData) {
      // 未登录时分享接口被风控/要求登录：提示配置 Cookie
      if (!cookie) {
        return { code: 403, msg: "豆包分享接口被风控：请配置 DOUBAO_COOKIE 后重试" };
      }
      return { code: 404, msg: "豆包视频不存在或已删除" };
    }
    return { code: 404, msg: "豆包视频中未找到可播放地址" };
  }

  const userInfo = shareData?.user_info || {};
  const videos = model.urls.length > 0 ? model.urls : [url];
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: (shareData && shareData.prompt) || "豆包 AI 视频",
      desc: undefined,
      author: userInfo.nickname || userInfo.user_name || "",
      avatar: userInfo.avatar || userInfo.avatar_url || "",
      cover: model.poster || (play && play.poster) || playInfo.poster_url || "",
      type: "video",
      url,
      videos:
        videos.length > 1
          ? videos.map((u, i) => ({
              title: i === 0 ? undefined : `清晰度 ${i + 1}`,
              url: u,
            }))
          : undefined,
    },
  };
}

/** AI 音乐分享：get_video_model 优先，Cookie 下 get_play_info 按音频输出 */
async function parseMusicSharing(shareUrl, cookie) {
  let parsed;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const vid = parsed.searchParams.get("vid") || parsed.searchParams.get("video_id") || "";
  if (!vid) {
    return { code: 400, msg: "链接无效：豆包音乐分享缺少 vid" };
  }

  const headers = buildHeaders(cookie, shareUrl);
  const model = await fetchVideoModelUrls(vid, headers);
  let play = null;
  if (cookie) play = await fetchPlayInfo(vid, headers);

  const audioUrl =
    play && play.mediaType === "audio" && play.url ? play.url : "";
  const url = audioUrl || model.urls[0] || "";
  if (!url) {
    return { code: 404, msg: "豆包音乐分享中未找到可播放地址" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: "豆包AI音乐分享",
      author: "",
      avatar: "",
      cover: model.poster || (play && play.poster) || "",
      type: audioUrl ? "music" : "video",
      url,
      audioUrl: audioUrl || undefined,
      videos:
        !audioUrl && model.urls.length > 1
          ? model.urls.map((u, i) => ({
              title: i === 0 ? undefined : `清晰度 ${i + 1}`,
              url: u,
            }))
          : undefined,
    },
  };
}

/** 对话/线程分享：data-fn-args 负载 → creation 实体 → 原图 / 无水印视频 */
async function parseThread(pageUrl, cookie) {
  let html = "";
  try {
    const res = await fetch(pageUrl, {
      redirect: "follow",
      headers: { "User-Agent": DESKTOP_UA },
    });
    if (res.ok) html = await res.text();
  } catch {
    // 页面请求失败按无数据处理
  }
  if (!html) {
    return { code: 404, msg: "豆包对话页面请求失败或内容为空" };
  }

  const roots = extractScriptPayloads(html);
  const { images, vids } = extractCreationMedia(findCreations(roots));

  const videoUrls = [];
  for (const vid of vids.slice(0, 5)) {
    const headers = buildHeaders(cookie, pageUrl);
    const model = await fetchVideoModelUrls(vid, headers);
    if (model.urls.length > 0) {
      videoUrls.push(...model.urls);
    } else if (cookie) {
      const play = await fetchPlayInfo(vid, headers);
      if (play && play.url) videoUrls.push(play.url);
    }
  }

  if (videoUrls.length === 0 && images.length === 0) {
    return { code: 404, msg: "豆包对话中未找到可下载的媒体" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: findFirstString(roots, "title") || "豆包对话分享",
      desc: extractThreadText(roots).join("\n") || undefined,
      author: "",
      avatar: "",
      cover: videoUrls.length > 0 ? "" : images[0],
      type: videoUrls.length > 0 ? "video" : "image",
      url: videoUrls[0] || images[0],
      videos:
        videoUrls.length > 1
          ? videoUrls.map((u, i) => ({
              title: i === 0 ? undefined : `清晰度 ${i + 1}`,
              url: u,
            }))
          : undefined,
      images: images.length > 0 ? images : undefined,
    },
  };
}

async function doubaoParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let parsed;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!/(^|\.)doubao\.com$/.test(host) && !/(^|\.)doubaocdn\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要豆包分享链接" };
  }

  const cookie = (process.env.DOUBAO_COOKIE || "").trim();

  let route = detectRoute(shareUrl);
  // 短链：跟随 302，CDN 直链直接返回，否则按落地页重新分发
  if (route.type === "short") {
    let finalUrl = shareUrl;
    try {
      const res = await fetch(shareUrl, {
        redirect: "follow",
        headers: { "User-Agent": DESKTOP_UA },
      });
      if (res.url) finalUrl = res.url;
    } catch {
      // 保持原链接继续分发
    }
    const pathOnly = finalUrl.split("?")[0];
    if (/\.(mp4|m4a|mp3)$/i.test(pathOnly)) {
      return {
        code: 200,
        msg: "解析成功",
        data: {
          title: "豆包分享",
          author: "",
          avatar: "",
          cover: "",
          type: /\.(m4a|mp3)$/i.test(pathOnly) ? "music" : "video",
          url: finalUrl,
        },
      };
    }
    route = detectRoute(finalUrl);
  }

  switch (route.type) {
    case "video":
      return parseVideoSharing(shareUrl, cookie);
    case "music":
      return parseMusicSharing(shareUrl, cookie);
    case "thread":
      return parseThread(shareUrl, cookie);
    default:
      return { code: 400, msg: "无法识别的豆包分享链接" };
  }
}

export default doubaoParse;
