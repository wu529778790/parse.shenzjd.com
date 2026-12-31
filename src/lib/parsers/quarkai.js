/**
 * 夸克 AI（Quark AI，阿里巴巴旗下 AI 生图/对话分享平台）解析
 * （纯函数模块，无 HTTP 边界）
 * 由 /api/quarkai 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与 quark_ai_parser.py，其底层
 * 与通义千问共享同一套 AI Studio 前端渲染协议，本模块直接落地为独立实现）：
 * 1. 链接形态：分享落地页
 *    https://act.quark.cn/apps/sharepages/routes/share?biz_id=ai_chat_v2&share_id=...；
 * 2. 抓取分享页 HTML（移动 UA），页面以 window.__INITIAL_PROPS__ = {...} 注入数据；
 * 3. initialData 字段可能是 JSON 字符串且带百分号编码，需二次解包；
 * 4. 直接字段：title/shareTitle/shareSubtitle、session、creator（nick/avatar）、
 *    images/image、playInfo；再对整棵树做深度遍历，按 URL 后缀归类
 *    视频（.mp4/.mov/.m4v/.webm、/video/）与图片（.jpg/.png/.webp/.gif），
 *    只认 url/downloadUrl/playUrl 这三个键名，去重保序；
 * 5. 免 Cookie 免登录态。
 */

const UA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

const isHttpUrl = (v) => typeof v === "string" && v.startsWith("http");

/** 从分享链接提取 share_id（query share_id/shareId，或 /share/chat/{id} 路径） */
export function extractShareId(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return "";
  }
  const sid = parsed.searchParams.get("share_id") || parsed.searchParams.get("shareId") || "";
  if (sid) return sid;
  const m = parsed.pathname.match(/\/share\/chat\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : "";
}

/** window.__INITIAL_PROPS__ 提取（括号配对防字符串内花括号截断） */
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

/** 解包 initialData：可能是 JSON 字符串且带百分号前缀编码，需递归二次解析 */
export function unwrapInitialData(props) {
  let raw = props?.initialData;
  if (raw == null) return null;
  if (typeof raw === "string") {
    if (raw.startsWith("%")) {
      try {
        raw = decodeURIComponent(raw);
      } catch {
        /* 编码异常按原文解析 */
      }
    }
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  return raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : raw;
}

/** URL 后缀 / 路径判定是否视频（处理转义的 \u0026） */
export function isVideoUrl(url) {
  if (!isHttpUrl(url)) return false;
  const clean = String(url).replace(/\\u0026/g, "&");
  let path = "";
  try {
    path = decodeURIComponent(new URL(clean).pathname).toLowerCase();
  } catch {
    path = clean.toLowerCase();
  }
  return /\.(mp4|mov|m4v|webm)$/.test(path) || path.includes("/video/") || path.includes(".mp4");
}

/** URL 后缀 / 路径判定是否图片（处理转义的 \u0026） */
export function isImageUrl(url) {
  if (!isHttpUrl(url)) return false;
  const clean = String(url).replace(/\\u0026/g, "&");
  let path = "";
  try {
    path = decodeURIComponent(new URL(clean).pathname).toLowerCase();
  } catch {
    path = clean.toLowerCase();
  }
  return /\.(jpg|jpeg|png|webp|gif)$/.test(path) || path.includes(".jpg") || path.includes(".png");
}

/** 深度遍历：只认 url/downloadUrl/playUrl 键名，按后缀归类视频与图片（去重保序） */
export function deepExtractMedia(data) {
  const videos = [];
  const images = [];
  const seen = new Set();
  const push = (u) => {
    const clean = String(u).replace(/\\u0026/g, "&");
    if (seen.has(clean)) return;
    seen.add(clean);
    if (isVideoUrl(clean)) videos.push(clean);
    else if (isImageUrl(clean)) images.push(clean);
  };
  const walk = (obj) => {
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [key, val] of Object.entries(obj)) {
        if (
          ["url", "downloadUrl", "playUrl"].includes(key) &&
          typeof val === "string" &&
          val.startsWith("http")
        ) {
          push(val);
        } else {
          walk(val);
        }
      }
    } else if (Array.isArray(obj)) {
      for (const item of obj) walk(item);
    }
  };
  walk(data);
  return { videos, images };
}

/**
 * 从解包后的 data 统一提取标题、作者与媒体：
 * 标题回落链 title/shareTitle/shareSubtitle → session.title →
 * session.record_list[0].query → request_messages[0].content；
 * 图片 data.images / data.image（dict 或字符串）；视频 data.playInfo。
 */
export function extractQuarkMedia(data) {
  if (!data || typeof data !== "object") {
    return { title: "", author: "", avatar: "", images: [], videos: [] };
  }
  let title = data.title || data.shareSubtitle || data.shareTitle || "";
  const session = data.session && typeof data.session === "object" ? data.session : {};
  if (!title) title = session.title || "";
  if (!title && Array.isArray(session.record_list) && session.record_list[0]) {
    const rec0 = session.record_list[0];
    const query = rec0?.query;
    if (typeof query === "string") title = query;
    else if (query && typeof query === "object") title = query.content || query.text || "";
    if (!title && Array.isArray(rec0?.request_messages) && rec0.request_messages[0]?.content) {
      title = rec0.request_messages[0].content;
    }
  }

  const creator = data.creator || data.content?.creator || {};
  const author = creator && typeof creator === "object" ? creator.nick || "" : "";
  const avatar = creator && typeof creator === "object" ? creator.avatar || "" : "";

  const imagesRaw = (Array.isArray(data.images) && data.images.length > 0
    ? data.images
    : data.image
      ? [data.image]
      : []);
  const images = [];
  for (const img of imagesRaw) {
    if (typeof img === "string" && isHttpUrl(img)) images.push(img);
    else if (img && typeof img === "object") {
      const u = img.url || img.downloadUrl || "";
      if (isHttpUrl(u)) images.push(u);
    }
  }

  const videos = [];
  if (data.playInfo && typeof data.playInfo === "object") {
    const u = data.playInfo.url || data.playInfo.downloadUrl || "";
    if (isHttpUrl(u)) videos.push(u);
  }

  // 直接字段为空时（或与直接字段合并去重）做深度兜底
  const deep = deepExtractMedia(data);
  const allImages = [...new Set([...images, ...deep.images])];
  const allVideos = [...new Set([...videos, ...deep.videos])];

  return {
    title: String(title || ""),
    author,
    avatar,
    images: allImages,
    videos: allVideos,
  };
}

async function quarkaiParse(shareUrl) {
  if (typeof shareUrl !== "string" || !isHttpUrl(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  if (!extractShareId(shareUrl)) {
    return { code: 400, msg: "无法从链接中提取夸克分享 ID（share_id）" };
  }

  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `夸克分享页请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `夸克分享页请求异常：${e.message}` };
  }

  const props = extractInitialProps(html);
  if (!props) {
    return { code: 404, msg: "未在夸克分享页中找到内容数据（可能已删除或链接失效）" };
  }
  const data = unwrapInitialData(props);
  const { title, author, avatar, images, videos } = extractQuarkMedia(data);

  if (videos.length === 0 && images.length === 0) {
    return { code: 404, msg: "夸克分享内容中未找到可下载的媒体（图片或视频）" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "夸克 AI 内容",
      type: videos.length > 0 ? "video" : "image",
      author,
      avatar,
      cover: images[0] || "",
      url: videos[0] || images[0],
      videos:
        videos.length > 1
          ? videos.map((u, i) => ({ title: i === 0 ? undefined : `备选流 ${i}`, url: u }))
          : undefined,
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default quarkaiParse;
