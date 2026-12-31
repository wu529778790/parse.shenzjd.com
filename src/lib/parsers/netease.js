/**
 * 网易云音乐解析（纯函数模块，无 HTTP 边界）
 * 由 /api/netease 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：163cn.tv 短链（跟随重定向）、music.163.com/song?id=、
 *    /mv?id=、fn.music.163.com/landing/mv|mlog、/event?id=；
 * 2. MV：公开接口 /api/mv/detail → brs 多清晰度按码率降序；
 * 3. 歌曲：/api/song/detail + /api/song/enhance/player/url（br=320000）
 *    + /api/song/lyric → 仅当接口明确返回完整播放 URL 才给音频
 *    （会员/付费/下架不把试听片段伪装成完整音频），LRC 转时间轴歌词；
 * 4. Mlog：分享页 window.__INITIAL_PROPS__ → mlogInfo.resource.content
 *    .video.urlInfos 多档签名视频；
 * 5. Event：桌面落地页 #event-data JSON → pics 原图、videoData 内嵌视频、
 *    关联歌曲音频。
 */

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const isHttpUrl = (v) => typeof v === "string" && v.startsWith("http");
const unique = (arr) => [...new Set(arr.filter(Boolean))];

/** 识别媒体类型与 ID */
export function detectMedia(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { type: null, id: "" };
  }
  const id = parsed.searchParams.get("id") || "";
  const path = parsed.pathname.toLowerCase();

  if (path.includes("/landing/mlog")) return { type: "mlog", id };
  if (path.includes("/landing/mv") || /\/(?:mv|mvdetail)(?:\/|$)/.test(path)) {
    return { type: "mv", id: id || parsed.pathname.replace(/\/+$/, "").split("/").pop() };
  }
  if (path.includes("/event")) return { type: "event", id };
  if (path.includes("/song")) return { type: "song", id };
  return { type: null, id };
}

/** LRC 文本 → [{start, text}] */
export function parseLrc(lrcText) {
  const subtitles = [];
  for (const line of String(lrcText || "").split(/\r?\n/)) {
    const m = line.trim().match(/\[(\d+):(\d+(?:\.\d+)?)\](.*)/);
    if (m && m[3].trim()) {
      subtitles.push({
        start: Math.round((parseInt(m[1], 10) * 60 + parseFloat(m[2])) * 1000) / 1000,
        text: m[3].trim(),
      });
    }
  }
  return subtitles.length > 0 ? subtitles : null;
}

/** MV brs → 多档地址按码率降序 */
export function rankBrs(brs) {
  const ranked = [];
  for (const [quality, url] of Object.entries(brs || {})) {
    if (!isHttpUrl(url)) continue;
    ranked.push({ rank: parseInt(quality, 10) || 0, url });
  }
  ranked.sort((a, b) => b.rank - a.rank);
  return unique(ranked.map((r) => r.url));
}

/** Mlog urlInfos → 按 resolution 降序 */
export function rankUrlInfos(entries) {
  const ranked = [];
  for (const entry of entries || []) {
    if (!entry || typeof entry !== "object" || !isHttpUrl(entry.url)) continue;
    const quality = Number(entry.resolution) || Number(entry.r) || 0;
    ranked.push({ quality, url: entry.url });
  }
  ranked.sort((a, b) => b.quality - a.quality);
  return unique(ranked.map((r) => r.url));
}

/** 递归收集 dict/list 里以 url 命名且是视频的地址 */
export function extractNestedVideoUrls(value) {
  const found = [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (
        key.toLowerCase().includes("url") &&
        isHttpUrl(child) &&
        /\.(mp4|mov|m3u8)(\?|$)/i.test(child.split("?")[0])
      ) {
        found.push(child);
      } else {
        found.push(...extractNestedVideoUrls(child));
      }
    }
  } else if (Array.isArray(value)) {
    for (const child of value) found.push(...extractNestedVideoUrls(child));
  }
  return unique(found);
}

/** window.__INITIAL_PROPS__ 提取（Mlog 分享页，括号配对防嵌套截断） */
export function extractInitialProps(html) {
  const idx = (html || "").indexOf("window.__INITIAL_PROPS__");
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

/** #event-data 提取（Event 桌面落地页，HTML 实体转义） */
export function extractEventData(html) {
  const m = (html || "").match(
    /<div[^>]+id="event-data"[^>]*>\s*([\s\S]*?)\s*<\/div>/i
  );
  if (!m) return null;
  const decoded = m[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  try {
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

async function requestJson(url, params) {
  const query = params ? `?${new URLSearchParams(params)}` : "";
  const res = await fetch(`https://music.163.com${url}${query}`, {
    headers: { "User-Agent": MOBILE_UA, Referer: "https://music.163.com/" },
  });
  if (!res.ok) return {};
  try {
    const json = await res.json();
    return json && typeof json === "object" ? json : {};
  } catch {
    return {};
  }
}

async function parseSong(songId, fallback = {}) {
  const numericId = parseInt(songId, 10);
  if (!Number.isFinite(numericId)) return null;

  const detail = await requestJson("/api/song/detail/", {
    id: numericId,
    ids: JSON.stringify([numericId]),
  });
  const song = detail?.songs?.[0] || fallback;

  const album = song.album || {};
  const artists = song.artists || [];
  const artist = Array.isArray(artists) && artists[0] ? artists[0] : null;

  const player = await requestJson("/api/song/enhance/player/url", {
    id: numericId,
    ids: JSON.stringify([numericId]),
    br: 320000,
  });
  const entry = player?.data?.[0];
  const audioUrl = isHttpUrl(entry?.url) ? entry.url : "";

  let lrc = "";
  const lyricResp = await requestJson("/api/song/lyric", {
    id: numericId, lv: 1, kv: 1, tv: -1,
  });
  if (typeof lyricResp?.lrc?.lyric === "string") lrc = lyricResp.lrc.lyric;

  return {
    title: song.name || "",
    cover: album.picUrl || album.blurPicUrl || "",
    author: artist?.name || "",
    authorId: String(artist?.id || ""),
    avatar: artist?.img1v1Url || artist?.picUrl || "",
    audioUrl,
    lrc,
  };
}

async function neteaseParse(shareUrl) {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const host = url.hostname.toLowerCase();
  const isNetease =
    /(^|\.)163\.com$/.test(host) || host === "163cn.tv";
  if (!isNetease) {
    return { code: 400, msg: "链接无效：需要网易云音乐分享链接" };
  }

  let pageUrl = shareUrl;
  // 163cn.tv 短链跟随
  if (host === "163cn.tv") {
    try {
      const res = await fetch(shareUrl, {
        redirect: "follow",
        headers: { "User-Agent": MOBILE_UA, Referer: "https://music.163.com/" },
      });
      if (res.ok && res.url) pageUrl = res.url;
    } catch {
      /* 跟随失败按原 URL 继续 */
    }
  }

  let media = detectMedia(pageUrl);
  let html = "";

  // Mlog 需要 SSR 数据；其它形态也可顺手抓页面
  try {
    const res = await fetch(pageUrl, {
      redirect: "follow",
      headers: { "User-Agent": MOBILE_UA, Referer: "https://music.163.com/" },
    });
    if (res.ok) {
      html = await res.text();
      if (!media.type) media = detectMedia(res.url || pageUrl);
    }
  } catch {
    /* 页面抓取失败仍可走 API */
  }

  if (media.type === "mv" && media.id) {
    const payload = await requestJson("/api/mv/detail", { id: media.id });
    const data = payload?.data || {};
    const videos = rankBrs(data.brs);
    if (videos.length === 0) {
      return { code: 404, msg: "网易云 MV 未返回可播放地址" };
    }
    const artist = Array.isArray(data.artists) && data.artists[0] ? data.artists[0] : null;
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: data.name || "网易云 MV",
        author: artist?.name || data.artistName || "",
        authorId: String(artist?.id || data.artistId || ""),
        avatar: artist?.img1v1Url || "",
        cover: data.cover || "",
        type: "video",
        url: videos[0],
        videos: videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u })),
      },
    };
  }

  if (media.type === "song" && media.id) {
    const song = await parseSong(media.id);
    if (!song) return { code: 400, msg: "无法解析歌曲 ID" };
    if (!song.audioUrl) {
      return {
        code: 404,
        msg: "该歌曲为会员/付费或已下架内容，无法获取完整音频",
      };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: song.title || "网易云歌曲",
        author: song.author,
        avatar: song.avatar,
        cover: song.cover,
        type: "music",
        name: song.title || "网易云歌曲",
        url: song.audioUrl,
        audioUrl: song.audioUrl,
        lyrics: song.lrc || undefined,
      },
    };
  }

  if (media.type === "mlog") {
    const props = extractInitialProps(html);
    const resource = props?.mlogInfo?.resource || {};
    const content = resource.content || {};
    const profile = resource.profile || {};
    const video = content.video || {};
    const videos = rankUrlInfos(video.urlInfos);
    const images = (Array.isArray(content.image) ? content.image : content.image ? [content.image] : [])
      .map((img) => (typeof img === "string" ? img : img?.originUrl || img?.url || img?.imageUrl))
      .filter(isHttpUrl);
    const songId = content.song?.id || resource.song?.id;

    if (videos.length === 0 && images.length === 0) {
      if (songId) {
        const song = await parseSong(songId);
        if (song?.audioUrl) {
          return buildSongResult(song);
        }
      }
      return { code: 404, msg: "网易云 Mlog 中未找到可下载的媒体" };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: content.title || content.text || "网易云动态",
        author: profile.nickname || profile.name || "",
        avatar: profile.avatarUrl || "",
        cover: video.coverUrl || video.frameUrl || "",
        type: videos.length > 0 ? "video" : "image",
        url: videos[0] || images[0],
        videos: videos.length > 1 ? videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u })) : undefined,
        images: images.length > 0 ? images : undefined,
      },
    };
  }

  if (media.type === "event" && media.id) {
    // Event 桌面落地页 event-data
    let eventData = null;
    try {
      const res = await fetch(pageUrl, {
        redirect: "follow",
        headers: { "User-Agent": DESKTOP_UA, Referer: "https://music.163.com/" },
      });
      if (res.ok) eventData = extractEventData(await res.text());
    } catch {
      /* 页面抓取失败 */
    }
    if (!eventData) {
      return { code: 404, msg: "网易云动态数据未找到（旧版动态可能已删除）" };
    }
    let content = {};
    try {
      content = JSON.parse(eventData.json || "{}");
    } catch {
      /* json 字段非法 */
    }
    const images = (eventData.pics || [])
      .map((p) => p?.originUrl || p?.pcRectangleUrl || p?.rectangleUrl)
      .filter(isHttpUrl);
    const videos = extractNestedVideoUrls(content.videoData || {});
    const songId = content.song?.id;

    if (videos.length === 0 && images.length === 0 && !songId) {
      return { code: 404, msg: "网易云动态中未找到可下载的媒体" };
    }

    if (songId && videos.length === 0) {
      const song = await parseSong(songId, content.song || {});
      if (song?.audioUrl) return buildSongResult(song);
    }

    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: content.title || content.msg || "网易云动态",
        author: eventData.user?.nickname || "",
        avatar: eventData.user?.avatarUrl || "",
        cover: images[0] || "",
        type: videos.length > 0 ? "video" : "image",
        url: videos[0] || images[0],
        images: images.length > 0 ? images : undefined,
        videos: videos.length > 1 ? videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u })) : undefined,
      },
    };
  }

  return { code: 400, msg: "无法识别网易云音乐链接中的内容类型" };
}

function buildSongResult(song) {
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: song.title || "网易云歌曲",
      author: song.author,
      avatar: song.avatar,
      cover: song.cover,
      type: "music",
      name: song.title || "网易云歌曲",
      url: song.audioUrl,
      audioUrl: song.audioUrl,
      lyrics: song.lrc || undefined,
    },
  };
}

export default neteaseParse;
