/**
 * X (Twitter)解析（纯函数模块，无 HTTP 边界）
 * 由 /api/twitter 路由与统一入口 /api/parse 直接函数调用；
 * 逻辑原样下沉自路由文件，行为未改动。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";
import { getRedirectLocation } from "@/lib/redirect-location";


function getTwitterToken(idStr) {
  const num = parseFloat(idStr);
  if (!Number.isFinite(num)) {
    return "";
  }
  const token = (num / 1e15) * Math.PI;
  let tokenStr = token.toString();
  if (tokenStr.includes("e") || tokenStr.includes("E")) {
    tokenStr = token.toFixed(16).replace(/\.?0+$/, "");
  }
  return tokenStr.replace(/0/g, "").replace(/\./g, "");
}

function extractTweetId(shareUrl) {
  const re = /(?:twitter\.com|x\.com)\/[^/]+\/status(?:es)?\/(\d+)/i;
  const m = shareUrl.match(re);
  return m?.[1] || "";
}

function extractFromVxTwitter(json) {
  if (!json || typeof json !== "object") return null;
  const authorName = json.user_name || json.user_screen_name || "";
  const authorScreenName = json.user_screen_name || "";
  const authorAvatar = json.user_profile_image_url || "";
  const title = json.text || "";

  let videoUrl = "";
  let coverUrl = "";
  const images = [];

  const mediaList = Array.isArray(json.media_extended)
    ? json.media_extended
    : [];
  for (const media of mediaList) {
    if (media?.type === "video" || media?.type === "gif") {
      if (media.url && !videoUrl) {
        videoUrl = media.url;
        coverUrl = media.thumbnail_url || coverUrl;
      }
    } else if (media?.type === "image" && media.url) {
      images.push(media.url);
    }
  }

  if (!videoUrl && Array.isArray(json.mediaURLs) && json.mediaURLs.length > 0) {
    const mp4 = json.mediaURLs.find((u) => /\.mp4(\?|$)/i.test(u));
    if (mp4) {
      videoUrl = mp4;
    } else if (images.length === 0) {
      images.push(...json.mediaURLs.filter(Boolean));
    }
  }

  if (videoUrl) coverUrl = coverUrl || images[0] || "";
  if (!videoUrl && images.length > 0) coverUrl = images[0];

  const type = videoUrl ? "video" : images.length > 0 ? "image" : "text";
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title,
      author: authorName || authorScreenName,
      avatar: authorAvatar,
      uid: authorScreenName,
      cover: coverUrl,
      url: videoUrl || images[0] || "",
      images: images.length > 0 ? images : undefined,
      type,
    },
  };
}

async function fetchViaVxTwitter(tweetId) {
  try {
    const res = await fetch(`https://api.vxtwitter.com/i/status/${tweetId}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return extractFromVxTwitter(await res.json());
  } catch {
    return null;
  }
}

async function parseVideoId(tweetId) {
  const token = getTwitterToken(tweetId);
  const apiUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${token}`;
  let primaryStatus = 0;
  let primaryJson = null;
  try {
    const res = await fetch(apiUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json",
        Referer: "https://platform.twitter.com/",
      },
      signal: AbortSignal.timeout(8000),
    });
    primaryStatus = res.status;
    if (res.ok) {
      primaryJson = await res.json();
    }
  } catch {
    /* 网络错误时降级到 vxtwitter */
  }

  // 2026-12 线上实证：cdn.syndication.twimg.com 对新加坡机房 IP 整段返回 403 Forbidden，
  // 降级请求 api.vxtwitter.com/i/status/{id} 可 200 返回完整媒体信息。
  if (!primaryJson) {
    const fallback = await fetchViaVxTwitter(tweetId);
    if (fallback) return fallback;
    return {
      code: primaryStatus || 502,
      msg: "Twitter syndication 请求失败",
    };
  }

  const json = primaryJson;
  const authorName = json.user?.name || "";
  const authorScreenName = json.user?.screen_name || "";
  const authorAvatar = json.user?.profile_image_url_https || "";
  const authorId = json.user?.id_str || "";
  const title = json.text || "";

  let videoUrl = "";
  let coverUrl = "";
  const images = [];

  const mediaDetails = json.mediaDetails;
  if (Array.isArray(mediaDetails)) {
    for (const media of mediaDetails) {
      const mediaType = media.type;
      if (mediaType === "video" || mediaType === "animated_gif") {
        coverUrl = media.media_url_https || "";
        const variants = media.video_info?.variants || [];
        let maxBitrate = 0;
        for (const v of variants) {
          if (v.content_type !== "video/mp4") continue;
          const br = v.bitrate || 0;
          const u = v.url || "";
          if (u && (br > maxBitrate || !videoUrl)) {
            maxBitrate = br;
            videoUrl = u;
          }
        }
        break;
      }
    }
  }

  if (!videoUrl && json.video?.variants) {
    coverUrl = json.video.poster || coverUrl;
    let maxBitrate = 0;
    for (const v of json.video.variants) {
      if (v.content_type !== "video/mp4") continue;
      const br = v.bitrate || 0;
      const u = v.url || "";
      if (u && (br > maxBitrate || !videoUrl)) {
        maxBitrate = br;
        videoUrl = u;
      }
    }
  }

  if (!videoUrl && Array.isArray(mediaDetails)) {
    for (const media of mediaDetails) {
      if (media.type === "photo" && media.media_url_https) {
        images.push(media.media_url_https);
      }
    }
    if (images.length > 0) {
      coverUrl = images[0];
    }
  }

  const displayName = authorName || authorScreenName;

  // 媒体类型语义：有视频 → video；无视频但有图 → image（url 指向第一张原图）；
  // 纯文字 → text（无可下载媒体，前端展示提示而非解析失败）
  const type = videoUrl ? "video" : images.length > 0 ? "image" : "text";

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title,
      author: displayName,
      avatar: authorAvatar,
      uid: authorId,
      cover: coverUrl || images[0] || "",
      url: videoUrl || images[0] || "",
      images: images.length > 0 ? images : undefined,
      type,
    },
  };
}

async function twitterParse(shareUrl) {
  let url = shareUrl;
  if (url.includes("t.co/")) {
    const loc = await getRedirectLocation(url, {
      "User-Agent": DEFAULT_MOBILE_UA,
    });
    if (!loc) {
      return { code: 400, msg: "t.co 短链解析失败" };
    }
    url = loc;
  }

  const tweetId = extractTweetId(url);
  if (!tweetId) {
    return { code: 400, msg: "无法从 URL 提取推文 ID" };
  }
  return parseVideoId(tweetId);
}

export default twitterParse;
