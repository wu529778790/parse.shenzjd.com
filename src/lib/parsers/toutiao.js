/**
 * 今日头条解析（纯函数模块，无 HTTP 边界）
 * 由 /api/toutiao 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档，免 Cookie）：
 * 1. 短链 m.toutiao.com/is/{code} / adshare.toutiao.com 跟随 302 到落地页；
 * 2. 移动端 SSR 页内 <script id="RENDER_DATA">（URL 编码的 JSON）提取
 *    articleInfo：视频作品带 playAuthTokenV2，微头条带 thread.threadBase；
 * 3. 视频作品：playAuthTokenV2 Base64 解码出 AWS 签名 Query，
 *    请求字节跳动 VOD 调度接口 https://vod.bytedanceapi.com/?{token}，
 *    PlayInfoList 里按 Bitrate 降序取最高清晰度 MP4；
 * 4. 微头条（articleType=weitoutiao）：threadBase.content / richContent
 *    正文 + largeImageList 配图 + user.info 作者 + seoTDK.title。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA };

/** 解码 RENDER_DATA（URL 编码 JSON）并返回解析后的对象 */
export function decodeRenderData(html) {
  const m = html.match(
    /<script[^>]*id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!m) return null;
  try {
    return JSON.parse(decodeURIComponent(m[1]));
  } catch {
    return null;
  }
}

/**
 * 在 RENDER_DATA 顶层键值对里找 articleInfo 节点
 * （SSR 数据顶层是「页面路径 → 页面数据」的映射，路径 key 不固定）
 */
export function findArticleInfo(renderData) {
  if (!renderData || typeof renderData !== "object") return null;
  for (const page of Object.values(renderData)) {
    const info = page?.articleInfo;
    if (info && typeof info === "object") return info;
  }
  return null;
}

/** playAuthTokenV2 → VOD 调度 Query（Base64 解码后的 Query 串，非法返回 ""） */
export function extractVodQuery(token) {
  if (!token) return "";
  try {
    const decoded = Buffer.from(token, "base64").toString("utf8");
    // 签名 Query 至少包含键值对（Action=GetPlayInfo&...）
    return decoded.includes("=") ? decoded.replace(/^\?/, "") : "";
  } catch {
    return "";
  }
}

/** VOD PlayInfoList 里按 Bitrate 降序选最高清晰度 MP4 直链 */
export function pickVodUrl(playInfoList) {
  const items =
    playInfoList?.PlayList ||
    playInfoList?.PlayInfoList?.PlayList ||
    (Array.isArray(playInfoList) ? playInfoList : []);
  const valid = (items || []).filter(
    (p) => p && typeof p.FileUrl === "string" && p.FileUrl.startsWith("http")
  );
  if (valid.length === 0) return "";
  const sorted = [...valid].sort(
    (a, b) => (Number(b.Bitrate) || 0) - (Number(a.Bitrate) || 0)
  );
  return sorted[0].FileUrl;
}

/** 微头条 threadBase → 归一化后的 { content, images, author, avatar, title } */
export function normalizeThreadBase(threadBase, seoTitle = "") {
  if (!threadBase || typeof threadBase !== "object") return null;
  const contentHtml = threadBase.richContent || threadBase.content || "";
  const images = (threadBase.largeImageList || [])
    .map((img) => (typeof img === "string" ? img : img?.url))
    .filter((u) => typeof u === "string" && u.startsWith("http"));
  const author = threadBase.user?.info?.name || threadBase.user?.info?.screen_name || "";
  const avatar = threadBase.user?.info?.avatarUrl || "";
  const title = (seoTitle || "").replace(/[-—]\s*今日头条\s*$/, "").trim();
  return {
    content: contentHtml,
    images,
    author,
    avatar,
    title: title || stripHtml(contentHtml).slice(0, 60),
  };
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 请求字节 VOD 调度接口，返回 { url } 或 { code, msg } */
async function resolveVodUrl(vodQuery) {
  const res = await fetch(`https://vod.bytedanceapi.com/?${vodQuery}`, {
    headers: UA_HEADERS,
  });
  if (!res.ok) {
    return { code: 400, msg: `字节 VOD 接口请求失败（HTTP ${res.status}）` };
  }
  const json = await res.json();
  const url = pickVodUrl(json);
  if (!url) {
    return { code: 404, msg: "VOD 调度接口未返回可播放地址" };
  }
  return { url };
}

async function toutiaoParse(shareUrl) {
  if (
    typeof shareUrl !== "string" ||
    !/toutiao\.com/i.test(shareUrl)
  ) {
    return { code: 400, msg: "链接无效：需要今日头条的分享链接" };
  }

  // 短链跟随（m.toutiao.com/is/xxx、adshare.toutiao.com）
  let pageUrl = shareUrl;
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (res.ok && res.url) pageUrl = res.url;
  } catch {
    // 跟随失败按原 URL 继续
  }

  let html = "";
  try {
    const res = await fetch(pageUrl, { redirect: "follow", headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `头条页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `头条页面请求异常：${e.message}` };
  }

  const articleInfo = findArticleInfo(decodeRenderData(html));
  if (!articleInfo) {
    return { code: 404, msg: "未在头条页面中找到内容数据（可能已删除或链接失效）" };
  }

  const author = articleInfo.mediaUser?.name || articleInfo.mediaUser?.screen_name || "";
  const avatar = articleInfo.mediaUser?.avatar_url || "";
  const cover = articleInfo.posterUrl || "";

  // 视频作品：playAuthTokenV2 → VOD 调度
  const token = articleInfo.playAuthTokenV2 || articleInfo.playAuthToken || "";
  if (token) {
    const vodQuery = extractVodQuery(token);
    if (vodQuery) {
      const vod = await resolveVodUrl(vodQuery);
      if (vod.url) {
        return {
          code: 200,
          msg: "解析成功",
          data: {
            title: articleInfo.title || "头条视频",
            author,
            avatar,
            cover,
            type: "video",
            url: vod.url,
          },
        };
      }
      return vod; // token 存在但调度失败：明确失败，不再走图文分支
    }
  }

  // 微头条 / 图文：thread.threadBase
  const thread = normalizeThreadBase(
    articleInfo.thread?.threadBase,
    articleInfo.seoTDK?.title
  );
  if (thread && (thread.images.length > 0 || thread.content)) {
    const images = thread.images.length > 0 ? thread.images : [];
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: thread.title || "头条图文",
        desc: stripHtml(thread.content).slice(0, 200),
        author: thread.author || author,
        avatar: thread.avatar || avatar,
        cover: cover || images[0] || "",
        type: images.length > 0 ? "image" : "text",
        url: images[0] || "",
        images: images.length > 0 ? images : undefined,
      },
    };
  }

  // 长文文章：articleInfo.content HTML
  const contentHtml = articleInfo.content || "";
  if (contentHtml) {
    const images = [];
    const imgRe = /(?:data-src|src)\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
    let m;
    while ((m = imgRe.exec(contentHtml)) !== null) {
      if (m[1].startsWith("http") && !images.includes(m[1])) images.push(m[1]);
    }
    if (images.length > 0) {
      return {
        code: 200,
        msg: "解析成功",
        data: {
          title: articleInfo.title || "头条文章",
          desc: stripHtml(contentHtml).slice(0, 200),
          author,
          avatar,
          cover: cover || images[0],
          type: "image",
          url: images[0],
          images,
        },
      };
    }
  }

  return { code: 404, msg: "头条内容中未找到可下载的媒体（视频/图集）" };
}

export default toutiaoParse;
