/**
 * QQ 音乐解析（纯函数模块，无 HTTP 边界）
 * 由 /api/qqmusic 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：c6.y.qq.com/base/fcgi-bin/u 短链、i.y.qq.com/v8/playsong.html
 *    （songid/songmid）、y.qq.com/n/ryqq/songDetail/{mid}、MV 页（vid）；
 * 2. 短链跟随重定向并解析 window.__ssrFirstPageData__ 补元数据；
 * 3. 歌曲：POST musicu.fcg 一次带 songinfo / playUrl(CgiGetVkey) /
 *    lyric(PlayLyricInfo) 三个模块 → sip+purl 音频直链、800x800 专辑封面、
 *    base64 LRC 歌词；
 * 4. MV：video.VideoDataServer + gosrf.Stream.MvUrlProxy 多档 MP4，
 *    filetype/newFileType 降序取最高清晰度；http 媒体地址统一升级 https。
 */

const API_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const httpsUpgraded = (url) =>
  typeof url === "string" && url.startsWith("http://") ? url.replace(/^http:/, "https:") : url;

/** 识别媒体类型与 ID：{ type: "mv"|"song"|null, vid, songmid, songid } */
export function detectMedia(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { type: null, vid: "", songmid: "", songid: "" };
  }
  const params = parsed.searchParams;
  const path = parsed.pathname;

  const vid = params.get("vid") || "";
  const pathMv = path.match(/\/(?:mv|mvDetail)\/([A-Za-z0-9]+)(?:\/|$)/);
  if (vid || pathMv) return { type: "mv", vid: vid || pathMv[1], songmid: "", songid: "" };

  const songmid = params.get("songmid") || params.get("songMid") || "";
  const songid = params.get("songid") || params.get("songId") || params.get("id") || "";
  const pathSong = path.match(/\/(?:songDetail|song)\/([A-Za-z0-9]+)(?:\/|$)/);
  if (songmid || songid || pathSong || path.includes("playsong")) {
    return {
      type: "song",
      vid: "",
      songmid: songmid || (pathSong ? pathSong[1] : ""),
      songid,
    };
  }
  return { type: null, vid: "", songmid: "", songid: "" };
}

/** 解析 window.__ssrFirstPageData__（JSON 字符串再套一层 JSON） */
export function extractSsrFirstPageData(html) {
  const m = (html || "").match(
    /window\.__ssrFirstPageData__\s*=\s*("(?:\\.|[^"\\])*")/
  );
  if (!m) return null;
  try {
    return JSON.parse(JSON.parse(m[1]));
  } catch {
    return null;
  }
}

/** LRC 文本 → [{start, text}]（无内容歌词行丢弃） */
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

/** track_info / SSR song → { title, cover, author, avatar, authorId } */
export function applySongMetadata(track) {
  if (!track || typeof track !== "object") return {};
  const title = track.name || track.title || "";
  const album = track.album || {};
  const albumMid =
    album.mid ||
    (typeof album.pmid === "string" ? album.pmid.replace(/_1$/, "") : "");
  const cover = albumMid
    ? `https://y.qq.com/music/photo_new/T002R800x800M000${albumMid}.jpg`
    : "";
  const singers = track.singer || track.singers || [];
  const singer = Array.isArray(singers) && singers[0] ? singers[0] : null;
  const singerMid = singer?.mid || (typeof singer?.pmid === "string" ? singer.pmid.replace(/_1$/, "") : "");
  return {
    title,
    cover,
    author: singer?.name || singer?.title || "",
    authorId: String(singer?.mid || singer?.id || ""),
    avatar: singerMid
      ? `https://y.qq.com/music/photo_new/T001R300x300M000${singerMid}.jpg`
      : "",
  };
}

/** MV 播放流提取：mp4/hls 各档按 filetype/newFileType 降序去重 */
export function extractMvStreams(streamData) {
  const streams = [];
  for (const kind of ["mp4", "hls"]) {
    for (const item of streamData?.[kind] || []) {
      if (!item || typeof item !== "object") continue;
      if (item.code !== undefined && item.code !== 0 && item.code !== null) continue;
      const candidates =
        item.url || item.freeflow_url || item.comm_url || [];
      const list = Array.isArray(candidates) ? candidates : [candidates];
      let url = list.find(
        (v) => typeof v === "string" && v.startsWith("http")
      );
      if (!url && typeof item.m3u8 === "string" && item.m3u8.startsWith("http")) {
        url = item.m3u8;
      }
      if (url) {
        const quality = Number(item.filetype) || Number(item.newFileType) || 0;
        streams.push({ quality, url: httpsUpgraded(url) });
      }
    }
  }
  streams.sort((a, b) => b.quality - a.quality);
  const urls = [];
  const seen = new Set();
  for (const s of streams) {
    if (!seen.has(s.url)) {
      seen.add(s.url);
      urls.push(s.url);
    }
  }
  return urls;
}

function songApiPayload({ songmid, songid }) {
  const numericId = parseInt(songid, 10) || 0;
  return {
    comm: {
      cv: 4747474,
      ct: 24,
      format: "json",
      inCharset: "utf-8",
      outCharset: "utf-8",
      notice: 0,
      platform: "yqq.json",
      needNewCode: 1,
      uin: 0,
    },
    songinfo: {
      module: "music.pf_song_detail_svr",
      method: "get_song_detail_yqq",
      param: { song_mid: songmid || "", song_id: numericId },
    },
    playUrl: {
      module: "vkey.GetVkeyServer",
      method: "CgiGetVkey",
      param: {
        guid: "2333333333",
        songmid: songmid ? [songmid] : [],
        songtype: [0],
        uin: "0",
        loginflag: 1,
        platform: "20",
      },
    },
    lyric: {
      module: "music.musichallSong.PlayLyricInfo",
      method: "GetPlayLyricInfo",
      param: { songMID: songmid || "", songID: numericId },
    },
  };
}

async function fetchSongData({ songmid, songid }) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "User-Agent": DESKTOP_UA,
      Referer: "https://y.qq.com/",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(songApiPayload({ songmid, songid })),
  });
  if (!res.ok) {
    return { code: 400, msg: `QQ 音乐接口请求失败（HTTP ${res.status}）` };
  }
  const result = await res.json();

  const trackInfo = result?.songinfo?.data?.track_info || {};
  const meta = applySongMetadata(trackInfo);

  const playData = result?.playUrl?.data || {};
  const sips = Array.isArray(playData.sip) ? playData.sip : [];
  const midurlinfo = Array.isArray(playData.midurlinfo) ? playData.midurlinfo : [];
  let audioUrl = "";
  const purl = midurlinfo[0]?.purl;
  if (purl) {
    const sip = sips.find((s) => typeof s === "string" && s.startsWith("http")) || sips[0] || "";
    if (sip) audioUrl = httpsUpgraded(`${sip}${purl}`);
  }

  let lyricsRaw = "";
  const lyricB64 = result?.lyric?.data?.lyric;
  if (typeof lyricB64 === "string" && lyricB64) {
    try {
      lyricsRaw = Buffer.from(lyricB64, "base64").toString("utf8");
    } catch {
      /* 歌词解码失败忽略 */
    }
  }

  return { meta, audioUrl, lrc: lyricsRaw };
}

async function fetchMvData(vid) {
  const payload = {
    comm: { ct: 24, cv: 0 },
    mvInfo: {
      module: "video.VideoDataServer",
      method: "get_video_info_batch",
      param: {
        vidlist: [vid],
        required: [
          "vid", "type", "sid", "cover_pic", "duration", "singers",
          "video_pay", "hint", "code", "msg", "name", "desc",
          "playcnt", "pubdate", "isfav", "gmid",
        ],
      },
    },
    mvUrl: {
      module: "gosrf.Stream.MvUrlProxy",
      method: "GetMvUrls",
      param: { vids: [vid], request_typet: 10001 },
    },
  };
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "User-Agent": MOBILE_UA,
      Referer: "https://y.qq.com/",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    return { code: 400, msg: `QQ 音乐 MV 接口请求失败（HTTP ${res.status}）` };
  }
  const result = await res.json();
  const metadata = result?.mvInfo?.data?.[vid] || {};
  const streamData = result?.mvUrl?.data?.[vid] || {};

  const title = metadata.name || metadata.raw_name || "";
  const cover = metadata.cover_pic || metadata.first_frame_pic || "";
  const singers = metadata.singers || metadata.related_singers || [];
  const singer = Array.isArray(singers) && singers[0] ? singers[0] : null;
  const author =
    singer?.name ||
    metadata.uploader_nick ||
    "";
  const avatar =
    singer?.picurl || singer?.avatar || metadata.uploader_headurl || "";

  return {
    title,
    cover,
    author,
    avatar,
    videos: extractMvStreams(streamData),
  };
}

async function qqmusicParse(shareUrl) {
  try {
    const host = new URL(shareUrl).hostname.toLowerCase();
    if (!(host === "y.qq.com" || host.endsWith(".y.qq.com"))) {
      return { code: 400, msg: "链接无效：需要 QQ 音乐分享链接" };
    }
  } catch {
    return { code: 400, msg: "链接无效" };
  }

  // 短链/页面抓取：跟随重定向补齐识别与 SSR 元数据
  let media = detectMedia(shareUrl);
  let ssrData = null;
  try {
    const res = await fetch(shareUrl, {
      redirect: "follow",
      headers: { "User-Agent": MOBILE_UA, Referer: "https://y.qq.com/" },
    });
    if (res.ok) {
      if (!media.type && res.url) media = detectMedia(res.url);
      const html = await res.text();
      ssrData = extractSsrFirstPageData(html);
    }
  } catch {
    /* 页面抓取失败时仍可走接口 */
  }

  if (media.type === "mv" || (media.vid && !media.songmid && !media.songid)) {
    const mv = await fetchMvData(media.vid);
    if (mv.code) return mv;
    if (!mv.videos || mv.videos.length === 0) {
      return { code: 404, msg: "QQ 音乐 MV 未返回可播放地址" };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: mv.title || "QQ 音乐 MV",
        author: mv.author,
        avatar: mv.avatar,
        cover: mv.cover,
        type: "video",
        url: mv.videos[0],
        videos: mv.videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u })),
      },
    };
  }

  if (media.type === "song" || media.songmid || media.songid) {
    // SSR 里的 song 数据可补 songmid
    const song = ssrData?.data?.song || ssrData?.song;
    if (song?.mid && !media.songmid) media.songmid = song.mid;
    if (song?.id && !media.songid) media.songid = String(song.id);

    if (!media.songmid && !media.songid) {
      return { code: 400, msg: "无法从链接中提取歌曲 ID" };
    }
    const songData = await fetchSongData(media);
    if (songData.code) return songData;
    const { meta, audioUrl, lrc } = songData;
    const ssrSongMeta = song ? applySongMetadata(song) : {};
    if (!audioUrl) {
      return {
        code: 404,
        msg: "该歌曲为会员/付费或已下架内容，无法获取完整音频",
      };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: meta.title || ssrSongMeta.title || "QQ 音乐歌曲",
        author: meta.author || ssrSongMeta.author || "",
        avatar: meta.avatar || ssrSongMeta.avatar || "",
        cover: meta.cover || ssrSongMeta.cover || "",
        type: "music",
        name: meta.title || "QQ 音乐歌曲",
        url: audioUrl,
        audioUrl,
        lyrics: lrc || undefined,
      },
    };
  }

  return { code: 400, msg: "无法识别 QQ 音乐链接中的歌曲或 MV 标识" };
}

export default qqmusicParse;
