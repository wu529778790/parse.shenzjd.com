/**
 * 海螺AI（Hailuo AI / MiniMax）视频分享解析（纯函数模块，无 HTTP 边界）
 * 由 /api/hailuo 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：hailuoai.com/share/ai-video/{id}（国内主站）、
 *    hailuoai.video/share/ai-video/{id}（国际域名）；
 * 2. 分享页是 Next.js App Router 流式 SSR（Streaming SSR），HTML 内嵌多个
 *    self.__next_f.push([1, "..."]) Flight 数据块，解码 JSON 转义后可
 *    递归定位 videoAsset 节点（含 Prompt、封面、视频多档直链、参考图）；
 * 3. 视频直链择优：videoURLs.downloadURLWithAIWatermark（去品牌大标，仅留
 *    极浅「AI生成」角标）→ downloadURL → videoURL（网页播放流，双重水印）
 *    → videoURLs.downloadURLWithHailuoWatermark；
 * 4. 兜底：页面 <script type="application/ld+json"> 的 VideoObject
 *    （name/description/contentUrl/thumbnailUrl/author）。
 */

const PC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const UA_HEADERS = {
  "User-Agent": PC_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const isHttpUrl = (v) => typeof v === "string" && v.startsWith("http");

/** 链接识别：仅接受海螺AI分享页链接 */
export function isHailuoUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isHost = host === "hailuoai.com" || host.endsWith(".hailuoai.com") || host === "hailuoai.video";
  return isHost && parsed.pathname.includes("/share/");
}

/** 提取分享 ID（/share/ai-video/{id} 等任意 /share/{type}/{id} 形态） */
export function extractShareId(urlStr) {
  try {
    const m = new URL(urlStr).pathname.match(/\/share\/[a-z0-9-]+\/([A-Za-z0-9_-]+)/i);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

/** 解码 Next.js Flight 流式数据块：self.__next_f.push([1, "..."]) 的字符串段 */
export function extractFlightChunks(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,\s*"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(`"${m[1]}"`));
    } catch {
      // 单块解码失败不影响其它块
    }
  }
  return chunks;
}

/** 递归查找树中目标 key 对应的 dict（Flight 节点层级不定） */
export function findKeyInTree(obj, targetKey) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findKeyInTree(item, targetKey);
      if (found) return found;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === targetKey && v && typeof v === "object" && !Array.isArray(v)) return v;
    const found = findKeyInTree(v, targetKey);
    if (found) return found;
  }
  return null;
}

/** videoAsset 多档直链择优：优先去品牌大标的 AI 角标版 */
export function pickVideoUrl(asset) {
  const urls = asset?.videoURLs && typeof asset.videoURLs === "object" ? asset.videoURLs : {};
  const candidates = [
    urls.downloadURLWithAIWatermark,
    asset.downloadURL,
    asset.videoURL,
    urls.downloadURLWithHailuoWatermark,
  ];
  return candidates.find(isHttpUrl) || "";
}

/** 从 videoAsset 拆出结构化字段（标题/封面/参考图/作者） */
export function applyVideoAsset(asset) {
  const originFiles = Array.isArray(asset.originFiles) ? asset.originFiles : [];
  const images = [];
  for (const item of originFiles) {
    if (!item || typeof item !== "object") continue;
    const u = item.url || item.coverUrl;
    if (isHttpUrl(u) && !images.includes(u)) images.push(u);
  }
  const userId = asset.userIDStr || asset.userID;
  return {
    title: asset.title || "",
    desc: asset.desc || "",
    videoUrl: pickVideoUrl(asset),
    cover: asset.coverURL || asset.promptImgURL || "",
    author: userId ? String(userId) : "",
    images,
  };
}

/** JSON-LD 兜底：取 application/ld+json 中的 VideoObject 节点（失败返回 null） */
export function extractLdJsonVideo(html) {
  const re =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[1].trim());
      const graph = Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
      for (const item of graph) {
        if (item && typeof item === "object" && item["@type"] === "VideoObject") {
          return item;
        }
      }
    } catch {
      // 该块非合法 JSON，继续找下一块
    }
  }
  return null;
}

/** 从 Flight 数据流定位 videoAsset（逐块解码 → 冒号后取 JSON → 递归查找） */
export function extractFlightVideoAsset(html) {
  for (const chunk of extractFlightChunks(html)) {
    if (!chunk.includes("videoAsset")) continue;
    const idx = chunk.indexOf(":");
    if (idx === -1) continue;
    try {
      const data = JSON.parse(chunk.slice(idx + 1));
      const asset = findKeyInTree(data, "videoAsset");
      if (asset) return asset;
    } catch {
      // Flight 流可能被截断分块，交给正则兜底
    }
  }

  // 兜底：直接在 HTML 中正则提取 videoAsset JSON 块
  const m = html.match(
    /"videoAsset":\s*(\{[\s\S]*?\})(?:,\s*"[a-zA-Z0-9_-]+":|\]|\})/
  );
  if (m) {
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  }
  return null;
}

async function hailuoParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  if (!isHailuoUrl(shareUrl)) {
    return { code: 400, msg: "链接无效：需要海螺AI分享链接" };
  }

  let html = "";
  try {
    const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `海螺AI分享页请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `海螺AI分享页请求异常：${e.message}` };
  }

  // 1. 优先 Next.js Flight SSR 数据流中的 videoAsset
  const asset = extractFlightVideoAsset(html);
  if (asset) {
    const fields = applyVideoAsset(asset);
    if (!fields.videoUrl) {
      return { code: 404, msg: "海螺AI作品中未找到可下载的视频直链" };
    }
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: fields.title || fields.desc.slice(0, 40) || "海螺AI作品",
        desc: fields.desc || undefined,
        author: fields.author,
        avatar: "",
        cover: fields.cover,
        type: "video",
        url: fields.videoUrl,
        images: fields.images.length > 0 ? fields.images : undefined,
      },
    };
  }

  // 2. 兜底 JSON-LD VideoObject
  const ld = extractLdJsonVideo(html);
  if (ld && isHttpUrl(ld.contentUrl)) {
    const author = ld.author && typeof ld.author === "object" ? (ld.author.name || "").trim() : "";
    return {
      code: 200,
      msg: "解析成功",
      data: {
        title: ld.name || ld.description || "海螺AI作品",
        desc: ld.description || undefined,
        author,
        avatar: "",
        cover: ld.thumbnailUrl || "",
        type: "video",
        url: ld.contentUrl,
      },
    };
  }

  return { code: 404, msg: "未在海螺AI分享页中找到视频数据（可能已删除或链接失效）" };
}

export default hailuoParse;
