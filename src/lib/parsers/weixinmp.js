/**
 * 微信公众号解析（纯函数模块，无 HTTP 边界）
 * 由 /api/weixinmp 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档，免 Cookie）：
 * 1. 直接抓取 mp.weixin.qq.com 的 SSR 文章页（支持 /s/ 短链与
 *    __biz&mid&idx&sn 长链、video_detail / audio_detail 落地页）；
 * 2. 元数据取内嵌 JS 变量（msg_title / nickname / user_name /
 *    msg_cdn_url / round_head_img）；
 * 3. 正文插图把 CDN 尺寸段 /640?、/300? 升级为 /0?（无损原画），
 *    过滤 mmbiz_svg / emoji 表情图标；
 * 4. 视频从 video_page_info / videoPageInfos 的 mp_video_trans_info
 *    多档转码里按 file_id 分组、按清晰度打分择优（1080P 超清优先）；
 * 5. 语音从 voice_encode_fileid 拼 res.wx.qq.com/voice/getvoice 直链。
 *
 * 注意：mpvideo.qpic.cn 直链有 Referer 防盗链（需 mp.weixin.qq.com）且
 * 302 调度，前端代理下载时必须带 Referer；链接里的 dis_k/dis_t/auth_key
 * 是限时签名，过期需重新解析。
 */

import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const REQUEST_HEADERS = {
  // 公众号 SSR 页对桌面/移动 UA 都下发完整内容，用移动 UA 保持与其它解析器一致
  "User-Agent": DEFAULT_MOBILE_UA,
};

/** HTML 实体解码（公众号 JS 变量里的标题/昵称带实体转义） */
export function decodeHtmlEntities(text) {
  if (!text) return "";
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

/** 从页面 HTML 中提取「JS 变量 = '值'」形式的单值（单/双引号都支持） */
function extractJsVar(html, varName) {
  const re = new RegExp(
    `var\\s+${varName}\\s*=\\s*(?:htmlDecode\\()?['"]([^'"]*)['"]`,
    "i"
  );
  const m = html.match(re);
  return m ? decodeHtmlEntities(m[1]) : "";
}

/**
 * 扫描页面中所有 mp_video_trans_info 数组（出现在 video_page_info 等
 * JS 变量里，一处文章可能内嵌多个视频），用括号配对取出完整 JSON 数组。
 */
export function extractTransInfoArrays(html) {
  const arrays = [];
  const keyRe = /["']?mp_video_trans_info["']?\s*[:=]\s*\[/gi;
  let m;
  while ((m = keyRe.exec(html)) !== null) {
    const start = html.indexOf("[", m.index + m[0].length - 1);
    if (start === -1) continue;
    let depth = 0;
    let inStr = false;
    let quote = "";
    let end = -1;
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
      } else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) continue;
    try {
      const arr = JSON.parse(html.slice(start, end + 1));
      if (Array.isArray(arr) && arr.length > 0) arrays.push(arr);
    } catch {
      // 非法片段跳过
    }
  }
  return arrays;
}

/**
 * 对单个视频的多档转码流打分择优：
 * video_quality_level（腾讯侧清晰度档位，越大越清）→ 分辨率 → 文件大小。
 * 返回画质最高的那条 url。
 */
export function pickBestTrans(transList) {
  const valid = (transList || []).filter(
    (t) => t && typeof t.url === "string" && t.url.startsWith("http")
  );
  if (valid.length === 0) return "";
  const scored = valid
    .map((t) => ({
      url: t.url,
      level: Number(t.video_quality_level) || 0,
      pixels: (Number(t.width) || 0) * (Number(t.height) || 0),
      size: Number(t.filesize) || 0,
      fileId: t.file_id || "",
    }))
    .sort(
      (a, b) =>
        b.level - a.level ||
        b.pixels - a.pixels ||
        b.size - a.size
    );
  return scored[0].url;
}

/**
 * 按视频 file_id 把多档转码流分组，每个视频独立择优，按出现顺序返回。
 */
export function extractVideoUrls(html) {
  const arrays = extractTransInfoArrays(html);
  const groups = new Map(); // file_id（或数组序号兜底）→ 首见档位列表
  for (const arr of arrays) {
    for (const t of arr) {
      const key = t?.file_id || `idx:${groups.size}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
  }
  const urls = [];
  for (const [, list] of groups) {
    const best = pickBestTrans(list);
    if (best) urls.push(best);
  }
  return urls;
}

/**
 * 正文插图提取：data-src / src 里的 mmbiz 图，尺寸段升级为 /0? 无损，
 * 过滤 svg 表情与 emoji 图标路径，保持出现顺序去重。
 */
export function extractContentImages(html) {
  const urls = [];
  const seen = new Set();
  const imgRe = /(?:data-src|src)\s*=\s*["'](https?:\/\/mmbiz\.qpic\.cn\/[^"']+)["']/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    let u = m[1];
    if (/mmbiz_svg|wx_fmt=svg|\/emoji/i.test(u)) continue;
    u = u.replace(/\/(?:640|300)\?wx_fmt=/i, "/0?wx_fmt=");
    if (seen.has(u)) continue;
    seen.add(u);
    urls.push(u);
  }
  return urls;
}

/** 从 voice_encode_fileid（mpvoice 标签或 audio_detail 页参数）拼音频直链 */
export function extractVoiceUrl(html, shareUrl) {
  let voiceId = "";
  // audio_detail 落地页的 voice_id 参数优先（页面里可能同时有 mpvoice 标签）
  if (shareUrl) {
    try {
      voiceId = new URL(shareUrl).searchParams.get("voice_id") || "";
    } catch {
      /* shareUrl 非法时忽略 */
    }
  }
  if (!voiceId) {
    const tagM = html.match(/voice_encode_fileid["'=:\s]+([\w-]{10,})/i);
    if (tagM) voiceId = tagM[1];
  }
  return voiceId
    ? `https://res.wx.qq.com/voice/getvoice?mediaid=${voiceId}`
    : "";
}

function weixinmpParse(shareUrl) {
  if (
    typeof shareUrl !== "string" ||
    !/(mp\.weixin\.qq\.com)/i.test(shareUrl)
  ) {
    return Promise.resolve({ code: 400, msg: "链接无效：需要 mp.weixin.qq.com 的文章或视频链接" });
  }
  return (async () => {
    let html = "";
    try {
      const res = await fetch(shareUrl, {
        redirect: "follow",
        headers: REQUEST_HEADERS,
      });
      if (!res.ok) {
        return { code: 400, msg: `公众号页面请求失败（HTTP ${res.status}）` };
      }
      html = await res.text();
    } catch (e) {
      return { code: 400, msg: `公众号页面请求异常：${e.message}` };
    }

    // 环境异常反爬拦截页：机房 IP / 频繁访问触发，稍后重试通常可恢复
    if (/环境异常|完成验证后即可继续访问|secitptpage\/verify/i.test(html)) {
      return { code: 429, msg: "公众号触发了环境安全验证，请稍后重试" };
    }
    // 终态：已删除 / 违规内容，不做无意义轮询
    if (/该内容已被发布者删除|此内容因违规无法查看/.test(html)) {
      return { code: 404, msg: "该公众号内容已被删除或因违规无法查看" };
    }

    const title =
      extractJsVar(html, "msg_title") ||
      decodeHtmlEntities(html.match(/<title>([^<]*)<\/title>/i)?.[1] || "");
    const author = extractJsVar(html, "nickname");
    const authorId = extractJsVar(html, "user_name");
    const avatar = extractJsVar(html, "round_head_img");
    const cover = extractJsVar(html, "msg_cdn_url");
    const desc = extractJsVar(html, "msg_desc");

    const videoUrls = extractVideoUrls(html);
    const images = extractContentImages(html);
    const audioUrl = extractVoiceUrl(html, shareUrl);

    if (videoUrls.length === 0 && images.length === 0 && !audioUrl) {
      return { code: 404, msg: "公众号内容中未找到可下载的媒体（视频/图集/音频）" };
    }

    const data = {
      title: title || author || "公众号内容",
      desc,
      author,
      authorId,
      avatar,
      cover: cover || images[0] || videoUrls[0] || "",
    };

    if (videoUrls.length > 0) {
      data.type = "video";
      data.url = videoUrls[0];
      if (videoUrls.length > 1) {
        data.videos = videoUrls.map((u, i) => ({
          title: videoUrls.length > 1 ? `视频 ${i + 1}` : undefined,
          url: u,
        }));
      }
      // 文章里视频与插图并存时把图集一并带回
      if (images.length > 0) data.images = images;
    } else if (images.length > 0) {
      data.type = "image";
      data.url = images[0];
      data.images = images;
    } else {
      data.type = "music";
      data.url = audioUrl;
    }
    if (audioUrl) data.audioUrl = audioUrl;

    return { code: 200, msg: "解析成功", data };
  })();
}

export default weixinmpParse;
