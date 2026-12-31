/**
 * 通义千问（Qwen）AI 创作作品与对话分享解析（纯函数模块，无 HTTP 边界）
 * 由 /api/qianwen 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，公开分享免 Cookie）：
 * 1. 链接形态：qianwen.my.cn/share/chat/{shareId}?biz_id=ai_qwen（SPA 对话分享）、
 *    activity.qianwen.com/r/ai-studio-mobile/qwen-external-share?shareId=...&authorId=...
 *    （AI Studio 移动分享长链）；
 * 2. 官方 SPA API 优先（新版分享页纯客户端渲染，HTML 无 SSR 数据，正则提取必失败）：
 *    POST https://chat2-api.qianwen.com/api/v1/share/info?pr=qwen&fr=mac
 *    body {share_id, biz_id} → data.session.record_list 里的生成结果；
 * 3. 兜底 HTML SSR：老版 AI Studio 页面 window.__INITIAL_PROPS__ →
 *    initialData 可能被 encodeURIComponent 双重编码（% 开头需先 unquote）；
 *    再不行退回 OpenGraph meta 标签（仅标题/封面）；
 * 4. 图片择优：images 节点 url 是无水印 1024 原图，downloadUrl 是带通义
 *    标识的导出图，必须优先取 url；视频走 playInfo 与深递归兜底。
 */

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const SHARE_INFO_API = "https://chat2-api.qianwen.com/api/v1/share/info?pr=qwen&fr=mac";

const isHttpUrl = (v) => typeof v === "string" && v.startsWith("http");
const unique = (arr) => [...new Set(arr.filter(Boolean))];

/** 链接识别：仅接受通义千问分享域名 */
export function isQianwenUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host === "qianwen.com" ||
      host === "qianwen.my.cn" ||
      host.endsWith(".qianwen.com") ||
      host.endsWith(".qianwen.my.cn")
    );
  } catch {
    return false;
  }
}

/** 提取 shareId 与 bizId（query 优先，SPA 对话链接回退路径段；bizId 默认 ai_qwen） */
export function extractShareInfo(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { shareId: "", bizId: "" };
  }
  const q = parsed.searchParams;
  const shareId = q.get("share_id") || q.get("shareId") || "";
  const chatMatch = parsed.pathname.match(/\/share\/chat\/([a-zA-Z0-9_-]+)/);
  const bizId = q.get("biz_id") || q.get("bizId") || "ai_qwen";
  return {
    shareId: shareId || (chatMatch ? chatMatch[1] : ""),
    bizId,
  };
}

/** 判定视频直链（后缀 / 路径段启发式，处理 \u0026 转义） */
export function isVideoUrl(url) {
  if (!isHttpUrl(url)) return false;
  const clean = url.replace(/\\u0026/g, "&");
  let path = "";
  try {
    path = decodeURIComponent(new URL(clean).pathname).toLowerCase();
  } catch {
    return false;
  }
  return /\.(mp4|mov|m4v|webm)$/.test(path) || path.includes("/video/") || path.includes(".mp4");
}

/** 判定图片直链 */
export function isImageUrl(url) {
  if (!isHttpUrl(url)) return false;
  const clean = url.replace(/\\u0026/g, "&");
  let path = "";
  try {
    path = decodeURIComponent(new URL(clean).pathname).toLowerCase();
  } catch {
    return false;
  }
  return /\.(jpg|jpeg|png|webp|gif)$/.test(path) || path.includes(".jpg") || path.includes(".png");
}

/** 深递归收集 url/downloadUrl/playUrl 字段并按类型归类（去重保序） */
export function deepExtractMedia(data) {
  const videos = [];
  const images = [];
  const seen = new Set();
  const walk = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      for (const item of obj) walk(item);
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (["url", "downloadUrl", "playUrl"].includes(k) && isHttpUrl(v)) {
        const clean = v.replace(/\\u0026/g, "&");
        if (seen.has(clean)) continue;
        seen.add(clean);
        if (isVideoUrl(clean)) videos.push(clean);
        else if (isImageUrl(clean)) images.push(clean);
      } else {
        walk(v);
      }
    }
  };
  walk(data);
  return { videos, images };
}

/** 从 API/SSR 数据统一提取标题、作者、图片与视频 */
export function extractFromData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { title: "", author: "", avatar: "", images: [], videos: [] };
  }

  let title = data.title || data.shareSubtitle || data.shareTitle || "";
  const session = data.session && typeof data.session === "object" ? data.session : {};
  if (!title) {
    title = session.title || "";
    const recordList = Array.isArray(session.record_list) ? session.record_list : [];
    const rec0 = recordList[0];
    if (!title && rec0 && typeof rec0 === "object") {
      const query = rec0.query;
      if (typeof query === "string") title = query;
      else if (query && typeof query === "object") title = query.content || query.text || "";
      const m0 = Array.isArray(rec0.request_messages) ? rec0.request_messages[0] : null;
      if (!title && m0 && typeof m0 === "object" && m0.content) title = m0.content;
    }
  }

  const creator =
    (data.creator && typeof data.creator === "object" ? data.creator : null) ||
    (data.content?.creator && typeof data.content.creator === "object" ? data.content.creator : null) ||
    {};
  const authorId = creator.authorId || creator.uid;

  // 图片：url 是无水印原图，downloadUrl 是带水印导出图，优先 url
  let imagesRaw = Array.isArray(data.images) ? data.images : [];
  if (imagesRaw.length === 0 && data.image) imagesRaw = [data.image];
  const images = [];
  for (const img of imagesRaw) {
    if (img && typeof img === "object") {
      if (isHttpUrl(img.url)) images.push(img.url);
      else if (isHttpUrl(img.downloadUrl)) images.push(img.downloadUrl);
    } else if (isHttpUrl(img)) {
      images.push(img);
    }
  }

  let videos = [];
  const playInfo = data.playInfo && typeof data.playInfo === "object" ? data.playInfo : null;
  if (playInfo) {
    const v = playInfo.url || playInfo.downloadUrl;
    if (isHttpUrl(v)) videos.push(v);
  }
  if (images.length === 0 || videos.length === 0) {
    const deep = deepExtractMedia(data);
    if (videos.length === 0) videos = deep.videos;
    if (images.length === 0) images.push(...deep.images);
  }

  return {
    title,
    author: creator.nick || "",
    avatar: creator.avatar || "",
    authorId: authorId ? String(authorId) : "",
    images: unique(images),
    videos: unique(videos),
  };
}

/** window.__INITIAL_PROPS__ 提取（括号配对防嵌套截断，失败返回 null） */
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

/** 处理 initialData 双重编码：% 开头先 unquote 再 JSON 反序列化 */
export function unwrapInitialData(raw) {
  let value = raw;
  if (typeof value === "string") {
    if (value.startsWith("%")) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // 非法百分号序列，按原样继续尝试
      }
    }
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const inner = value.data;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner;
    return value;
  }
  return null;
}

/** 请求官方 SPA 分享接口（返回 data dict 或 null） */
async function fetchShareInfo(shareId, bizId) {
  try {
    const res = await fetch(SHARE_INFO_API, {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ share_id: shareId, biz_id: bizId }),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.code === 0 && json.data && typeof json.data === "object") {
      const data = json.data;
      return data.session || data.title ? data : null;
    }
    return null;
  } catch {
    return null;
  }
}

async function qianwenParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  if (!isQianwenUrl(shareUrl)) {
    return { code: 400, msg: "链接无效：需要通义千问分享链接" };
  }

  const { shareId, bizId } = extractShareInfo(shareUrl);

  // 1. 官方 SPA API 优先（新版 share/chat 页面纯客户端渲染）
  let fields = null;
  if (shareId) {
    const data = await fetchShareInfo(shareId, bizId);
    if (data) fields = extractFromData(data);
  }

  // 2. 回退 HTML SSR（老版 AI Studio 页面）
  if (!fields || (fields.videos.length === 0 && fields.images.length === 0)) {
    let html = "";
    try {
      const res = await fetch(shareUrl, {
        redirect: "follow",
        headers: { "User-Agent": MOBILE_UA, Accept: "text/html,*/*" },
      });
      if (res.ok) html = await res.text();
    } catch {
      // 页面抓取失败走 OpenGraph 兜底
    }

    if (html) {
      const props = extractInitialProps(html);
      if (props) {
        const data = unwrapInitialData(props.initialData ?? props);
        const ssrFields = extractFromData(data || {});
        if (ssrFields.videos.length > 0 || ssrFields.images.length > 0) {
          fields = ssrFields;
        }
      }
    }
  }

  if (!fields || (fields.videos.length === 0 && fields.images.length === 0)) {
    return {
      code: 404,
      msg: "未在通义千问分享中找到可下载的媒体（可能已删除、过期或接口受限）",
    };
  }

  const isVideo = fields.videos.length > 0;
  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: fields.title || "通义千问作品",
      author: fields.author,
      avatar: fields.avatar,
      cover: fields.images[0] || "",
      type: isVideo ? "video" : "image",
      url: isVideo ? fields.videos[0] : fields.images[0],
      images: !isVideo && fields.images.length > 0 ? fields.images : undefined,
      videos: isVideo && fields.videos.length > 1
        ? fields.videos.map((u, i) => ({ title: i === 0 ? undefined : `清晰度 ${i + 1}`, url: u }))
        : undefined,
    },
  };
}

export default qianwenParse;
