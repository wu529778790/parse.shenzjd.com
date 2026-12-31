/**
 * 配音秀（peiyinxiu）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/peiyinxiu 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie、免登录态）：
 * 1. 分享链接形态：https://www.peiyinxiu.com/m/{作品ID}（公开作品页）；
 * 2. 作品页初始化时直接把播放配置写入内联脚本，无需再调任何接口；
 * 3. 从页面结构提取元数据：
 *    - #wlui 节点的 data-uid 属性 → 作者 ID；
 *    - .filmName 节点的 data-title 属性（缺省取节点文本，再兜底 og:title）；
 *    - .athorName span 文本（去 @）→ 作者昵称；.userHead 节点 src → 头像；
 *    - 内联脚本里的 filmurl → 无水印 MP4、filmimg → 封面（兜底 og:image）；
 * 4. filmurl/filmimg 可能是协议相对地址（//xxx），统一补全为 https。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const UA_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Referer: "https://www.peiyinxiu.com/",
};

/** HTML 实体反转义（脚本/属性里常见的 &amp; 等转义） */
export function decodeEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 协议相对地址补全；非 http(s) 返回空串 */
export function toAbsoluteUrl(url) {
  if (typeof url !== "string" || !url) return "";
  const decoded = decodeEntities(url).trim();
  if (decoded.startsWith("//")) return `https:${decoded}`;
  if (/^https?:\/\//i.test(decoded)) return decoded;
  return "";
}

/** 从内联脚本里取 `key: 'value'` 形式的配置值（如 filmurl / filmimg） */
export function extractScriptValue(html, key) {
  const m = (html || "").match(new RegExp(`\\b${key}\\s*:\\s*['"]([^'"]+)['"]`, "i"));
  return m ? toAbsoluteUrl(m[1]) : "";
}

/** 取 <meta property="og:xxx" content="...">（属性顺序不定，逐标签扫描） */
export function extractMetaContent(html, property) {
  const tagRe = /<meta\b[^>]*>/gi;
  let tag;
  while ((tag = tagRe.exec(html || ""))) {
    if (new RegExp(`property=["']${property}["']`, "i").test(tag[0])) {
      const content = tag[0].match(/content=["']([^"']*)["']/i);
      if (content) return decodeEntities(content[1]);
    }
  }
  return "";
}

/** 去掉 HTML 标签只留文本 */
function stripTags(fragment) {
  return String(fragment || "").replace(/<[^>]*>/g, "");
}

/**
 * 解析配音秀作品页 HTML，抽出结构化元数据（纯函数，供单测）。
 * 取不到的字段返回空串，不抛错。
 */
export function parseSharePage(html) {
  const page = (html || "").toString();
  const out = { authorId: "", title: "", author: "", avatar: "", videoUrl: "", cover: "" };

  // #wlui 根节点的 data-uid → 作者 ID
  const wlui = page.match(/<div\b[^>]*\bid=["']wlui["'][^>]*>/i);
  if (wlui) {
    const uid = wlui[0].match(/data-uid=["']?(\d+)/i);
    if (uid) out.authorId = uid[1];
  }

  // .filmName 节点：优先 data-title 属性，缺省取节点文本
  const film = page.match(
    /<(\w+)\b[^>]*class=["'][^"']*filmName[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i
  );
  if (film) {
    const dataTitle = film[0].match(/data-title=["']([^"']*)["']/i);
    out.title = (dataTitle && dataTitle[1]) || stripTags(film[2]).trim();
  }

  // .athorName 内的 span 文本 → 昵称（去 @ 前缀）
  const author = page.match(
    /athorName[\s\S]{0,120}?<span[^>]*>([^<]+)<\/span>/i
  );
  if (author) out.author = author[1].replace(/^@+/, "").trim();

  // .userHead 节点 src → 头像（src 可能写在 class 之前，取节点附近窗口匹配）
  const headIdx = page.indexOf("userHead");
  if (headIdx !== -1) {
    const windowHtml = page.slice(Math.max(0, headIdx - 200), headIdx + 300);
    const src = windowHtml.match(/src=["']([^"']+)["']/i);
    if (src) out.avatar = toAbsoluteUrl(src[1]);
  }

  out.videoUrl = extractScriptValue(page, "filmurl");
  out.cover =
    extractScriptValue(page, "filmimg") || extractMetaContent(page, "og:image");
  return out;
}

async function peiyinxiuParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)peiyinxiu\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要配音秀作品分享链接" };
  }

  let html = "";
  try {
    const res = await fetch(shareUrl, { headers: UA_HEADERS });
    if (!res.ok) {
      return { code: 400, msg: `配音秀页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `配音秀页面请求异常：${e.message}` };
  }

  const page = parseSharePage(html);
  if (!page.videoUrl) {
    return {
      code: 404,
      msg: "配音秀作品页未找到视频地址（可能已删除或链接失效）",
    };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: page.title || "配音秀作品",
      author: page.author,
      avatar: page.avatar,
      cover: page.cover,
      type: "video",
      url: page.videoUrl,
    },
  };
}

export default peiyinxiuParse;
