/**
 * 腾讯频道（pd.qq.com）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/tencentchannel 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 频道分享短链 https://pd.qq.com/s/xxx 直接 GET（PC UA + Referer），
 *    跟随 302 落到频道帖子页；
 * 2. 帖子页内 <script type="application/ld+json"> 结构化数据含
 *    headline / author.name / author.url / video.contentUrl / video.thumbnailUrl；
 * 3. 兜底：og:title / og:image meta、<video src> 与
 *    qchannelvideo.photo.qq.com 的 MP4 直链正则、poster JSON 字段；
 * 4. EdgeOne WAF（EO-Bot-Js-Token / Qua7lMrVs）需要浏览器执行 JS 挑战
 *    才能签发 Cookie，Node 端无法复现 → 明确返回 429 而非解析出空结果。
 * 标题形如「帖子名｜频道名｜腾讯频道」，可顺带拆出频道名作为补充信息。
 */

const PC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** EdgeOne WAF 挑战页特征（出现即说明需要浏览器签发 EO-Bot-Js-Token Cookie） */
export function isEdgeOneChallenge(html) {
  return /EO-Bot-Js-Token|Qua7lMrVs/.test(html || "");
}

/** 提取页面内全部 application/ld+json 块（解析失败的块跳过） */
export function extractLdJson(html) {
  const docs = [];
  for (const m of (html || "").matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    try {
      const data = JSON.parse(m[1]);
      if (data && typeof data === "object" && !Array.isArray(data)) docs.push(data);
    } catch {
      /* 非法 JSON 块跳过 */
    }
  }
  return docs;
}

/** 从 ld+json 文档列表中合并出元数据（先出现者优先） */
export function pickLdMetadata(docs) {
  const meta = { title: "", author: "", avatar: "", videoUrl: "", coverUrl: "" };
  for (const data of docs || []) {
    meta.title = meta.title || cleanText(data.headline || data.text);
    const author = data.author;
    if (author && typeof author === "object") {
      meta.author = meta.author || cleanText(author.name);
      meta.avatar = meta.avatar || cleanUrl(author.url);
    }
    const video = data.video;
    if (video && typeof video === "object") {
      meta.videoUrl = meta.videoUrl || cleanUrl(video.contentUrl);
      meta.coverUrl = meta.coverUrl || cleanUrl(video.thumbnailUrl);
    }
  }
  return meta;
}

/** og:title / og:image meta 兜底 */
export function extractOgMeta(html) {
  return {
    title: matchFirst(html, [
      /<meta[^>]+property=["']og:title["'][^>]+content=["'](.*?)["']/i,
      /<meta[^>]+content=["'](.*?)["'][^>]+property=["']og:title["']/i,
    ]),
    cover: matchFirst(html, [
      /<meta[^>]+property=["']og:image["'][^>]+content=["'](.*?)["']/i,
      /<meta[^>]+content=["'](.*?)["'][^>]+property=["']og:image["']/i,
    ]),
  };
}

/** 视频直链兜底：<video src> 与 qchannelvideo 直链 */
export function extractVideoUrl(html) {
  return matchFirst(html, [
    /<video[^>]+src=["']([^"']+)["']/i,
    /"contentUrl"\s*:\s*"([^"]+qchannelvideo[^"]+)"/,
    /(https?:\/\/qchannelvideo\.photo\.qq\.com\/[^"'< >\s]+\.mp4[^"'< >\s]*)/,
  ]);
}

/** 帖子作者兜底：poster JSON 字段 */
export function extractPoster(html) {
  return {
    nick: matchFirst(html, [
      /"poster":\{[\s\S]*?"nick":"([^"]+)"/,
      /发帖作者:([^,，\s"']+)/,
    ]),
    avatar: matchFirst(html, [/"poster":\{[\s\S]*?"avatar":"([^"]+)"/]),
  };
}

/** 标题「帖子名｜频道名｜腾讯频道」→ 拆出频道名 */
export function extractGuildName(title) {
  const m = /｜([^｜]+)｜腾讯频道/.exec(title || "");
  return m ? m[1].trim() : "";
}

/** HTML 反转义 + 去首尾空白（对应 Python html.unescape） */
export function cleanText(value) {
  if (value == null) return "";
  return unescapeEntities(String(value)).trim();
}

/** 文本反转义并修复 JSON 转义斜杠与 &amp; 后得到可用 URL */
export function cleanUrl(value) {
  const text = cleanText(value);
  return text ? text.replace(/\\\//g, "/").replace(/&amp;/g, "&") : "";
}

function unescapeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function matchFirst(html, patterns) {
  for (const pattern of patterns) {
    const m = (html || "").match(pattern);
    if (m && m[1] != null) return cleanText(m[1]);
  }
  return "";
}

async function tencentchannelParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)qq\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要腾讯频道分享链接" };
  }

  // 短链/帖子页直接 GET 并跟随 302（pd.qq.com 即短链入口）
  let html = "";
  try {
    const res = await fetch(shareUrl, {
      redirect: "follow",
      headers: {
        "User-Agent": PC_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Referer: "https://pd.qq.com/",
      },
    });
    if (!res.ok) {
      return { code: 400, msg: `腾讯频道页面请求失败（HTTP ${res.status}）` };
    }
    html = await res.text();
  } catch (e) {
    return { code: 400, msg: `腾讯频道页面请求异常：${e.message}` };
  }

  // EdgeOne WAF 挑战页需要浏览器执行 JS 才能拿到正文，Node 端不硬刚
  if (isEdgeOneChallenge(html)) {
    return { code: 429, msg: "腾讯频道触发 EdgeOne 人机验证，暂无法解析，请稍后重试" };
  }

  // 1. ld+json 结构化数据（首选）
  const meta = pickLdMetadata(extractLdJson(html));

  // 2. og meta / video 标签 / poster JSON 兜底
  const og = extractOgMeta(html);
  const title = meta.title || og.title;
  const cover = meta.coverUrl || cleanUrl(og.cover);
  const videoUrl = meta.videoUrl || cleanUrl(extractVideoUrl(html));
  const poster = extractPoster(html);
  const author = meta.author || poster.nick;
  const avatar = meta.avatar || cleanUrl(poster.avatar);

  if (!title && !videoUrl) {
    return { code: 404, msg: "未在腾讯频道页面中找到内容数据（可能已删除或链接失效）" };
  }
  if (!videoUrl) {
    return { code: 404, msg: "腾讯频道内容中未找到可下载的视频" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "腾讯频道视频",
      author,
      avatar,
      cover,
      type: "video",
      url: videoUrl,
    },
  };
}

export default tencentchannelParse;
