/**
 * 拼多多（Pinduoduo）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/pinduoduo 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现）：
 * 1. 链接形态：
 *    - 多多视频：mobile.yangkeduo.com/fyxmkief.html?feed_id=...&goods_id=...
 *    - 实物/评价分享：goods.html?ps=...（307 重定向到 mall_quality_assurance.html，
 *      重定向 URL 查询参数携带 _oak_share_url=高清实物原图）与
 *      mall_quality_assurance.html?goods_id=...&review_id=...&_oak_share_url=...
 *    - 普通商品：goods.html?goods_id=...（官方已下线 SSR 数据，成功率有限，尽力而为）
 * 2. 多多视频：POST /proxy/api/api/hub/dsp_detail/weak/list/get（备用
 *    api.pinduoduo.com），需要环境变量 PINDUODUO_COOKIE（PDDAccessToken=xxx），
 *    且官方风控要求 anti-content 动态验签（前端指纹算法，JS 侧无法离线生成，
 *    以空值携带，接口拦截时统一返回 403 提示配置 Cookie）；
 *    从 result.feeds[0].data 提取 h5_auto_play_url 等视频直链、cover 封面、
 *    title 标题与 author_info 作者；
 * 3. 实物/评价秀：307 重定向 URL 解码 _oak_share_url 直接得到高清原图，免 Cookie；
 * 4. 普通商品兜底：抓取 goods 页面残留 window.rawData SSR 数据（多数已下线，
 *    取不到即 404）。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const PDD_HOST_RE = /(^|\.)yangkeduo\.com$|(^|\.)pinduoduo\.com$/i;
const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA, Referer: "https://mobile.yangkeduo.com/" };
const VIDEO_API_ENDPOINTS = [
  "https://mobile.yangkeduo.com/proxy/api/api/hub/dsp_detail/weak/list/get",
  "https://api.pinduoduo.com/api/hub/dsp_detail/weak/list/get",
];

/** 识别拼多多链接中的类型与关键参数（非拼多多域名或无参数返回 null） */
export function detectPddParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  if (!PDD_HOST_RE.test(parsed.hostname)) return null;

  const get = (key) => parsed.searchParams.get(key) || "";
  const params = {
    feedId: get("feed_id"),
    goodsId: get("goods_id"),
    reviewId: get("review_id"),
    ps: get("ps"),
    oakShareUrl: get("_oak_share_url"),
  };
  const hasAny =
    params.feedId || params.goodsId || params.ps || params.oakShareUrl;
  if (!hasAny) return null;
  if (params.ps || params.oakShareUrl) params.type = "share";
  else if (params.feedId) params.type = "feed";
  else params.type = "goods";
  return params;
}

/** 从最终落地 URL 的查询参数中提取 _oak_share_url 高清实物原图（解码后返回） */
export function extractOakShareUrl(finalUrl) {
  try {
    return new URL(finalUrl).searchParams.get("_oak_share_url") || "";
  } catch {
    return "";
  }
}

/** 提取页面内联 window.rawData SSR 数据（多数商品页已下线，取不到返回 null） */
export function extractRawData(html) {
  const m = (html || "").match(
    /window\.rawData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/i
  );
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** 从商品 rawData 中提取标题 / 轮播图 / 视频 */
export function extractGoodsMedia(rawData) {
  const goods =
    rawData?.store?.initDataObj && typeof rawData.store.initDataObj === "object"
      ? rawData.store.initDataObj.goods
      : null;
  if (!goods || typeof goods !== "object") return null;

  const images = [];
  const banner = goods.banner || goods.gallery || goods.top_gallery || [];
  for (const item of Array.isArray(banner) ? banner : []) {
    const url = typeof item === "string" ? item : item?.url;
    if (typeof url === "string" && url.startsWith("http") && !images.includes(url)) {
      images.push(url);
    }
  }
  const video = goods.video;
  const videoUrl =
    typeof video === "string"
      ? video
      : video && typeof video === "object"
        ? video.url || video.play_url || ""
        : "";
  return {
    title: typeof goods.goods_name === "string" ? goods.goods_name : "",
    images,
    videoUrl,
    cover: goods.hd_thumb_url || goods.thumb_url || "",
  };
}

/** 从多多视频 feed 数据中择优提取视频 / 封面 / 标题 / 作者 */
export function extractFeedMedia(feedData) {
  if (!feedData || typeof feedData !== "object") return null;
  let videoUrl = "";
  let cover = "";
  for (const media of Array.isArray(feedData.feedMedia) ? feedData.feedMedia : []) {
    const url = media?.url || media?.playUrl || "";
    const mediaType = Number(media?.mediaType);
    if (mediaType === 1 && url && !videoUrl) videoUrl = url;
    else if (mediaType === 2 && url && !cover) cover = url;
  }
  if (!videoUrl) {
    videoUrl =
      feedData.h5_auto_play_url ||
      feedData.native_auto_play_url ||
      feedData.playUrl ||
      feedData.linkUrl ||
      "";
  }
  if (!cover) {
    cover = feedData.cover || feedData.blur_cover || feedData.thumbUrl || "";
  }

  const title =
    feedData.feedTitle ||
    feedData.title ||
    feedData.feedDesc ||
    feedData.desc ||
    feedData.goods_v2?.goods_info?.goods_name ||
    "";

  const authorInfo = feedData.author_info || feedData.authorInfo || {};
  return {
    title: String(title || "").trim(),
    videoUrl,
    cover,
    author: {
      nickname: authorInfo.authorName || authorInfo.nickname || "",
      avatar: authorInfo.avatar || "",
    },
  };
}

/** 构造多多视频 weak/list/get 请求体 */
function buildFeedPayload(feedId, shareUrl) {
  const listId = Math.random().toString(36).slice(2, 12);
  return {
    base: {
      scene_id: "55",
      mode: 0,
      direction: 0,
      list_id: listId,
      ext: JSON.stringify({
        feed_id_list: [feedId],
        page_from: "602100",
        load_author: true,
        load_data: true,
        url: shareUrl,
      }),
    },
    anti_content: "",
  };
}

/** 请求多多视频接口（双端点依次尝试），成功返回 feeds[0].data */
async function fetchFeedData(payload, cookie, shareUrl) {
  for (const endpoint of VIDEO_API_ENDPOINTS) {
    try {
      const headers = {
        "Content-Type": "application/json;charset=UTF-8",
        "User-Agent": UA_HEADERS["User-Agent"],
        Referer: shareUrl,
        Origin: "https://mobile.yangkeduo.com",
        "anti-content": payload.anti_content,
        Cookie: cookie,
      };
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) continue;
      const json = await res.json();
      const feeds = json?.result?.feeds;
      if (Array.isArray(feeds) && feeds.length > 0) {
        const data = feeds[0]?.data;
        if (data && typeof data === "object") return data;
      }
    } catch {
      // 换备用端点重试
    }
  }
  return null;
}

async function pinduoduoParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }

  let params = detectPddParams(shareUrl);

  // ps 短链：跟随 307 重定向，从落地 URL 提取 _oak_share_url 等真实参数
  if (params?.ps && !params.oakShareUrl) {
    try {
      const res = await fetch(`https://mobile.yangkeduo.com/goods.html?ps=${encodeURIComponent(params.ps)}`, {
        redirect: "follow",
        headers: UA_HEADERS,
      });
      if (res.ok && res.url) {
        const oak = extractOakShareUrl(res.url);
        if (oak) {
          params = detectPddParams(res.url) || params;
          params.oakShareUrl = oak;
        } else {
          params = detectPddParams(res.url) || params;
        }
      }
    } catch {
      // 短链展开失败按原参数继续
    }
  }

  if (!params) {
    return { code: 400, msg: "链接无效：需要拼多多商品/评价/多多视频分享链接" };
  }

  const images = [];
  let cover = "";
  let videoUrl = "";
  let author = { nickname: "", avatar: "" };
  let title = "";

  // 1. 实物/评价秀：_oak_share_url 高清原图，免 Cookie
  if (params.oakShareUrl) {
    images.push(params.oakShareUrl);
    cover = params.oakShareUrl;
    title = params.reviewId
      ? `拼多多评价分享 (商品ID: ${params.goodsId}, 评价ID: ${params.reviewId})`
      : `拼多多商品 (商品ID: ${params.goodsId})`;
  }

  // 2. 多多视频：feed_id 需 Cookie + anti-content 验签
  if (params.feedId && !videoUrl) {
    const cookie = (process.env.PINDUODUO_COOKIE || "").trim();
    if (!cookie) {
      return {
        code: 403,
        msg: "多多视频解析需要配置 PINDUODUO_COOKIE（如 PDDAccessToken=xxx）",
      };
    }
    const feedData = await fetchFeedData(
      buildFeedPayload(params.feedId, shareUrl),
      cookie,
      shareUrl
    );
    const media = extractFeedMedia(feedData);
    if (media?.videoUrl) {
      videoUrl = media.videoUrl;
      cover = cover || media.cover;
      title = media.title || title;
      author = media.author;
    } else if (!images.length) {
      return {
        code: 403,
        msg: "多多视频接口被拼多多风控拦截（anti-content 验签不通过），请检查 PINDUODUO_COOKIE 是否有效",
      };
    }
  }

  // 3. 普通商品兜底：goods 页面残留 window.rawData（官方多数已下线 SSR）
  if (!videoUrl && images.length === 0 && params.goodsId) {
    try {
      const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
      if (res.ok) {
        const goods = extractGoodsMedia(extractRawData(await res.text()));
        if (goods) {
          title = goods.title || title;
          images.push(...goods.images);
          videoUrl = goods.videoUrl || "";
          cover = goods.cover || images[0] || "";
        }
      }
    } catch {
      // 商品页抓取失败走统一失败分支
    }
  }

  if (!videoUrl && images.length === 0) {
    return {
      code: 404,
      msg: "未在拼多多链接中提取到可下载的媒体（纯商品页已下线 SSR 数据，建议使用带图评价分享或多多视频链接）",
    };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "拼多多内容",
      author: author.nickname,
      avatar: author.avatar,
      cover: cover || images[0] || "",
      type: videoUrl ? "video" : "image",
      url: videoUrl || images[0],
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default pinduoduoParse;
