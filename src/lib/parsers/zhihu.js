/**
 * 知乎解析（纯函数模块，无 HTTP 边界）
 * 由 /api/zhihu 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档）：
 * 1. 通过 URL 形态识别内容类型：专栏文章 zhuanlan.zhihu.com/p/{id}、
 *    问答回答 /question/{qid}/answer/{aid}、视频 /zvideo/{id}、想法 /pin/{id}；
 * 2. 抓取页面内 <script id="js-initialData"> 的 SSR JSON：
 *    - article：题图 titleImage + 正文 HTML 里的 data-original/data-actualsrc 原图；
 *    - answer：answers 列表取正文图与封面 thumbnail；
 *    - zvideo：video.playlist 按体积降序取最高码率 MP4；
 *    - pin：content 数组里的 image.originalUrl/rawUrl 与内嵌视频；
 * 3. initialData 缺失或风控时回退 OpenGraph 元数据兜底。
 *
 * Cookie：公开内容免配置；机房 IP 触发知乎风控（403/错误码 40362）时
 * 可配置 ZHIHU_COOKIE 环境变量注入登录态。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

/** 识别知乎内容类型与 ID（类型：article / answer / zvideo / pin） */
export function extractContentId(shareUrl) {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    return null;
  }
  const path = url.pathname;

  let m = path.match(/^\/p\/(\d+)/);
  if (m && /zhuanlan\.zhihu\.com$/i.test(url.hostname)) {
    return { type: "article", id: m[1] };
  }
  m = path.match(/\/answer\/(\d+)/);
  if (m) return { type: "answer", id: m[1] };
  m = path.match(/^\/zvideo\/(\d+)/);
  if (m) return { type: "zvideo", id: m[1] };
  m = path.match(/^\/pin\/(\d+)/);
  if (m) return { type: "pin", id: m[1] };
  // www.zhihu.com/p/{id} 也是专栏文章
  m = path.match(/^\/p\/(\d+)/);
  if (m && /(^|\.)zhihu\.com$/i.test(url.hostname)) {
    return { type: "article", id: m[1] };
  }
  return null;
}

/** 提取页面内 js-initialData SSR JSON（缺失/损坏返回 null） */
export function getInitialData(html) {
  const m = html.match(
    /<script[^>]*id="js-initialData"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** 从正文 HTML 收集知乎图床原图（data-original / data-actualsrc / src） */
export function extractHtmlImages(html) {
  if (!html) return [];
  const urls = [];
  const seen = new Set();
  const imgRe =
    /(?:data-original|data-actualsrc|src)\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    const u = m[1];
    // 过滤头像/表情等小图与内联 SVG
    if (/_b\.jpg$|_xb\.jpg$|\.svg(\?|$)|qpic\.cn\/emoji/i.test(u)) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    urls.push(u);
  }
  return urls;
}

/** 从 video.playlist 里选最高码率的 MP4 直链 */
export function pickVideoUrl(playlist) {
  const items = (playlist || []).filter(
    (p) => p && typeof p.url === "string" && p.url.startsWith("http")
  );
  if (items.length === 0) return "";
  const sorted = [...items].sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  return sorted[0].url;
}

/** 提取正文/题图合成图集：题图置顶，正文图去重 */
export function buildImageList(titleImage, contentHtml) {
  const list = [];
  const seen = new Set();
  for (const u of [titleImage, ...extractHtmlImages(contentHtml)]) {
    if (!u || seen.has(u)) continue;
    seen.add(u);
    list.push(u);
  }
  return list;
}

/** OpenGraph 兜底：og:title / og:image / og:video 等元标签 */
export function getOgFallback(html) {
  const meta = (prop) => {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`,
      "i"
    );
    const m = html.match(re);
    if (m) return m[1];
    // content 可能出现在 property 之前
    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`,
      "i"
    );
    return html.match(re2)?.[1] || "";
  };
  return {
    title: decodeHtmlEntities(meta("og:title") || meta("twitter:title")),
    cover: meta("og:image") || meta("twitter:image"),
    video: meta("og:video:url") || meta("og:video") || meta("twitter:player:stream"),
    desc: decodeHtmlEntities(meta("og:description") || meta("description")),
  };
}

function decodeHtmlEntities(text) {
  if (!text) return "";
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m2, name) => named[name.toLowerCase()] ?? m2);
}

/** 各内容类型 → { title, author, avatar, cover, url, images } */
export function buildResultFromInitialData(initialData, type) {
  const data = initialData?.data;
  if (!data) return null;

  if (type === "article" && data.article) {
    const a = data.article;
    const images = buildImageList(a.titleImage || a.title_image, a.content || a.excerpt || "");
    return {
      title: a.title || "",
      author: a.author?.name || "",
      avatar: a.author?.avatarUrl || "",
      cover: images[0] || "",
      url: "",
      images,
      desc: stripHtml(a.excerpt || ""),
    };
  }

  if (type === "answer") {
    const answers = data.answers || data.answer || [];
    const ans = Array.isArray(answers) ? answers[0] : null;
    if (!ans) return null;
    const images = buildImageList(ans.thumbnail, ans.content || "");
    return {
      title: stripHtml(ans.excerpt || ans.content || "").slice(0, 60) || "知乎回答",
      author: ans.author?.name || "",
      avatar: ans.author?.avatarUrl || "",
      cover: images[0] || "",
      url: "",
      images,
      desc: stripHtml(ans.excerpt || ""),
    };
  }

  if (type === "zvideo" && data.zvideo) {
    const v = data.zvideo;
    return {
      title: v.title || "",
      author: v.author?.name || "",
      avatar: v.author?.avatarUrl || "",
      cover: v.thumbnail || v.image || "",
      url: pickVideoUrl(v.video?.playlist),
      images: [],
      desc: stripHtml(v.description || ""),
    };
  }

  if (type === "pin" && data.pin) {
    const pin = data.pin;
    const images = [];
    let pinVideo = "";
    for (const item of pin.content || []) {
      if (item?.type === "image" && item.image) {
        const u = item.image.rawUrl || item.image.originalUrl || item.image.url || "";
        if (u) images.push(u);
      } else if (item?.type === "video" && item.video) {
        pinVideo = pickVideoUrl(item.video.playlist);
      }
    }
    if (!pinVideo && pin.video) pinVideo = pickVideoUrl(pin.video.playlist);
    const text = (pin.content || [])
      .filter((c) => c?.type === "text")
      .map((c) => c.content || "")
      .join(" ");
    return {
      title: text.slice(0, 60) || "知乎想法",
      author: pin.author?.name || "",
      avatar: pin.author?.avatarUrl || "",
      cover: images[0] || "",
      url: pinVideo,
      images,
      desc: text,
    };
  }

  return null;
}

function stripHtml(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

async function zhihuParse(shareUrl) {
  if (typeof shareUrl !== "string" || !shareUrl.includes("://")) {
    return { code: 400, msg: "链接无效" };
  }
  const ref = extractContentId(shareUrl);
  if (!ref) {
    return { code: 400, msg: "链接无效：需要知乎的文章/回答/视频/想法链接" };
  }

  const headers = { "User-Agent": DEFAULT_MOBILE_UA };
  const cookie = process.env.ZHIHU_COOKIE;
  if (cookie) headers.Cookie = cookie;

  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers });
    if (res.status === 403) {
      return {
        code: 403,
        msg: "知乎触发了风控（403），服务端可配置 ZHIHU_COOKIE 后重试",
      };
    }
    if (!res.ok) {
      return { code: 400, msg: `知乎页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `知乎页面请求异常：${e.message}` };
  }

  // 知乎风控错误码 40362 也会以 200 + 错误 JSON 的形式下发
  if (/"(?:error_?code|code)"\s*[:=]\s*"?40362/.test(html)) {
    return { code: 403, msg: "知乎风控拦截（40362），请配置 ZHIHU_COOKIE 或稍后重试" };
  }

  const og = getOgFallback(html);
  let built = null;
  const initialData = getInitialData(html);
  if (initialData) {
    built = buildResultFromInitialData(initialData, ref.type);
  }

  // initialData 缺失/结构变化时用 OG 兜底（至少保底标题/封面/内嵌视频）
  const title = built?.title || og.title;
  const author = built?.author || "";
  const avatar = built?.avatar || "";
  const url = built?.url || og.video;
  const images = built?.images && built.images.length > 0 ? built.images : og.cover ? [og.cover] : [];
  const cover = built?.cover || og.cover || images[0] || "";

  if (!url && images.length === 0) {
    return { code: 404, msg: "知乎内容中未找到可下载的媒体（视频/图集）" };
  }

  const data = {
    title: title || "知乎内容",
    desc: built?.desc || og.desc,
    author,
    avatar,
    cover,
  };

  if (url) {
    data.type = "video";
    data.url = url;
    if (images.length > 0) data.images = images;
  } else {
    data.type = "image";
    data.url = images[0];
    data.images = images;
  }

  return { code: 200, msg: "解析成功", data };
}

export default zhihuParse;
