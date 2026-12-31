/**
 * 得物（Poizon）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/dewu 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档）：
 * 1. 短链 https://dw4.co/t/A/xxx → 302 跟随到 m.dewu.com/rn-activity/community-share?trendId=...
 * 2. 分享页是 Next.js SSR，页面里有 <script id="__NEXT_DATA__"> 注入的
 *    props.pageProps.metaOGInfo.data[0]，内含标题/正文/封面/作者与媒体列表；
 * 3. media.list 中 mediaType==='video' 是无水印 720P 原画 MP4，
 *    'img' 是高清图集大图；视频缺失时降级 content.videoShareUrl。
 * 免 Cookie，免登录态。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const UA_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA };

/** 提取页面内 Next.js SSR 注入的 __NEXT_DATA__ JSON（失败返回 null） */
export function extractNextData(html) {
  const m = html.match(
    /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** 从 __NEXT_DATA__ 中取 metaOGInfo.data[0]（各层缺一不可，取不到返回 null） */
export function extractMetaOgInfo(nextData) {
  const content =
    nextData?.props?.pageProps?.metaOGInfo?.data?.[0]?.content ?? null;
  if (!content || typeof content !== "object") return null;
  return content;
}

/** 从 media.list 拆出无水印视频与图集大图 */
export function extractMediaList(content) {
  const list = Array.isArray(content?.media?.list) ? content.media.list : [];
  let videoUrl = "";
  const images = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const u = typeof item.url === "string" ? item.url : "";
    if (!u) continue;
    if (item.mediaType === "video" && !videoUrl) {
      videoUrl = u;
    } else if (item.mediaType === "img") {
      images.push(u);
    }
  }
  return { videoUrl, images };
}

async function dewuParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }

  // 短链跟随：dw4.co 302 到 m.dewu.com 社区分享页
  let pageUrl = shareUrl;
  try {
    const res = await fetch(shareUrl, {
      redirect: "follow",
      headers: UA_HEADERS,
    });
    if (res.ok && res.url) pageUrl = res.url;
  } catch {
    // 短链跟随失败时按原 URL 继续（可能本身就是长链）
  }

  let html = "";
  try {
    const res = await fetch(pageUrl, { headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `得物页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `得物页面请求异常：${e.message}` };
  }

  // Next.js __NEXT_DATA__（兜底不做脆弱的字符串反解，取不到统一明确失败）
  const content = extractMetaOgInfo(extractNextData(html));
  if (!content) {
    return { code: 404, msg: "未在得物分享页中找到内容数据（可能已删除或链接失效）" };
  }

  const { videoUrl, images } = extractMediaList(content);
  const fallbackVideo =
    typeof content.videoShareUrl === "string" ? content.videoShareUrl : "";
  const url = videoUrl || fallbackVideo;

  if (!url && images.length === 0) {
    return { code: 404, msg: "得物内容中未找到可下载的媒体（视频或图集）" };
  }

  const author = (content.userInfo?.userName || "").trim();
  const avatar = content.userInfo?.icon || "";
  const cover = content.cover?.url || "";
  const title = content.title || "";
  const desc = content.content || "";

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || desc.slice(0, 40) || "得物内容",
      desc,
      type: url ? "video" : "image",
      author,
      avatar,
      cover: cover || images[0] || "",
      url: url || images[0],
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default dewuParse;
