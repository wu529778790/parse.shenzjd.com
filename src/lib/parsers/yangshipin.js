/**
 * 央视频解析（纯函数模块，无 HTTP 边界）
 * 由 /api/yangshipin 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 官方分享短链 yspapp.cn/{code} 用 HTML meta refresh 跳转，自动跟随到
 *    落地页（m.yangshipin.cn/portrait_video?vid=... / video?type=0&vid=... /
 *    static/article.html?articleid=...）；
 * 2. 横屏视频页 window.__STATE_video__ → payloads.sharevideo（vid/title/cover），
 *    竖屏微短剧页 window.__STATE_portrait_video__ → payloads.videoDataList
 *    .items[0].videoData；图文资讯走开放接口 comment.yangshipin.cn
 *    /web/article/article_info（固定 vappid/vsecret，免登录）；
 * 3. 视频流：playvv.yangshipin.cn/playvinfo 需要 cKey 8.1 签名——
 *    先探针取服务端时间戳 curTime，再按前端算法生成 cKey
 *    （AES-128-CBC + PKCS7，固定 key/iv，32 位有符号哈希），请求后
 *    从 vl.vi[0] 的 ul.ui[0].url + fn + fvkey 拼出 MP4 直链。
 */

import crypto from "node:crypto";
import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const BASE_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Referer: "https://m.yangshipin.cn/",
};

/** cKey 8.1 签名（AES-128-CBC + PKCS7，前端同款算法） */
export function generateCkey(vid, rnd, guid, platform = "4330701", appVer = "1.3.5") {
  const part1 = `|${vid}|${rnd}|mg3c3b04ba|${appVer}|${guid}|${platform}|`;
  const part2 = "https://m.yangshipin.cn/|mozilla/5.0 (iphone; cpu||Mozilla|Netscape|iPhone|";
  const tr = part1 + part2;

  // 前端 32 位有符号整数哈希（Java String.hashCode 同款）
  let pr = 0;
  for (const ch of tr) {
    const code = ch.codePointAt(0);
    pr = (Math.imul(pr, 32) - pr + code) >>> 0;
    if (pr >= 0x80000000) pr -= 0x100000000;
  }
  const ur = `|${pr}${tr}`;

  const key = Buffer.from("4e2918885fd98109869d14e0231a0bf4", "hex");
  const iv = Buffer.from("16b17e519ddd0ce5b79d7a63a4dd801c", "hex");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(ur, "utf8"), cipher.final()]);
  return `--01${encrypted.toString("hex").toUpperCase()}`;
}

/** 从 state_key（window.__STATE_xxx__）后的第一个 { 做括号配对提取 JSON */
export function extractStateJson(html, stateKey) {
  const idx = html.indexOf(stateKey);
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

/** meta refresh 跳转地址（yspapp.cn 短链落地页；URL 值可能带单引号包裹） */
export function extractMetaRefresh(html) {
  const m = html.match(
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=["']?([^"'>\s]+)/i
  );
  return m ? m[1] : "";
}

/** SSR 状态里提取 vid/标题/封面/作者（横屏 sharevideo 或竖屏 videoData） */
export function extractVideoMetaFromStates(html) {
  const landscape = extractStateJson(html, "__STATE_video__");
  const sharevideo = landscape?.payloads?.sharevideo;
  if (sharevideo?.vid) {
    return {
      vid: sharevideo.vid,
      title: sharevideo.title || sharevideo.om_info?.title || "",
      cover: sharevideo.cover_pic || sharevideo.coverUrl || "",
      author: sharevideo.om_info?.title || "",
      avatar: "",
    };
  }

  const portrait = extractStateJson(html, "__STATE_portrait_video__");
  const videoData =
    portrait?.payloads?.videoDataList?.items?.[0]?.videoData || null;
  if (videoData?.vid) {
    return {
      vid: videoData.vid,
      title: videoData.title || "",
      cover: videoData.shareItem?.shareImgUrl || videoData.coverUrl || "",
      author: videoData.detailFollowItem?.actorItem?.nickname || "",
      avatar: videoData.detailFollowItem?.actorItem?.avatar || "",
    };
  }

  return null;
}

/** playvinfo 响应（可能包 JSONP 括号）解析 → MP4 直链 */
export function parsePlayvinfo(text) {
  const json = JSON.parse(text.trim().replace(/^[^(]*\(/, "").replace(/\)$/, ""));
  const vi = json?.vl?.vi?.[0];
  if (!vi) return null;
  const baseUrl = vi?.ul?.ui?.[0]?.url || "";
  const fn = vi?.fn || "";
  const fvkey = vi?.fvkey || "";
  if (!baseUrl || !fn || !fvkey) return null;
  return {
    url: `${baseUrl}${fn}?vkey=${fvkey}&platform=2`,
    title: vi.ti || "",
  };
}

/** playvv.yangshipin.cn/playvinfo：探针取 curTime → cKey 签名请求 → MP4 直链 */
async function fetchVideoUrlByVid(vid) {
  const guid = crypto.randomUUID().replace(/-/g, "");
  const api = "https://playvv.yangshipin.cn/playvinfo";

  // 1. 探针：取服务端同步时间戳
  const probeParams = new URLSearchParams({ vid, platform: "4330701", otype: "json" });
  const probeRes = await fetch(`${api}?${probeParams}`, { headers: BASE_HEADERS });
  if (!probeRes.ok) {
    return { code: 400, msg: `央视频播放接口探针失败（HTTP ${probeRes.status}）` };
  }
  const probeText = (await probeRes.text()).trim().replace(/^[^(]*\(/, "").replace(/\)$/, "");
  let curTime;
  try {
    curTime = String(JSON.parse(probeText).curTime || Math.floor(Date.now() / 1000));
  } catch {
    curTime = String(Math.floor(Date.now() / 1000));
  }

  // 2. cKey 签名请求
  const reqParams = new URLSearchParams({
    charge: "0",
    defaultfmt: "auto",
    otype: "json",
    guid,
    flowid: `${guid}_4330701`,
    platform: "4330701",
    sdtfrom: "v7007",
    defnpayver: "1",
    appVer: "1.3.5",
    host: "m.yangshipin.cn",
    ehost: `https://m.yangshipin.cn/portrait_video?vid=${vid}`,
    refer: "m.yangshipin.cn",
    sphttps: "1",
    sphls: "1",
    _rnd: curTime,
    spwm: "4",
    vid,
    defn: "fhd",
    encryptVer: "8.1",
    cKey: generateCkey(vid, curTime, guid),
  });
  const res = await fetch(`${api}?${reqParams}`, { headers: BASE_HEADERS });
  if (!res.ok) {
    return { code: 400, msg: `央视频播放接口请求失败（HTTP ${res.status}）` };
  }
  let parsed;
  try {
    parsed = parsePlayvinfo(await res.text());
  } catch {
    return { code: 404, msg: "央视频播放接口未返回可播放地址（cKey 校验失败或节目下线）" };
  }
  if (!parsed) {
    return { code: 404, msg: "央视频播放接口未返回可播放地址（节目可能已下线）" };
  }
  return { url: parsed.url, title: parsed.title };
}

/** 图文资讯开放接口（固定客户端身份参数，免登录） */
async function fetchArticleInfo(articleId) {
  const params = new URLSearchParams({
    vappid: "59306155",
    vsecret: "b42702bf7309a179d102f3d51b1add2fda0bc7ada64cb801",
    raw: "1",
    targetId: "1",
    id: articleId,
  });
  for (const api of [
    "https://comment.yangshipin.cn/web/article/article_info",
    "https://h5access.yangshipin.cn/web/article/article_info",
  ]) {
    try {
      const res = await fetch(`${api}?${params}`, { headers: BASE_HEADERS });
      if (!res.ok) continue;
      const json = await res.json();
      const data = json?.data;
      if (!data || data.errCode !== 0) continue;
      return data;
    } catch {
      // 换备用域名
    }
  }
  return null;
}

/** 富文本 HTML → 自然段落纯文本 */
function cleanArticleHtml(htmlContent) {
  if (!htmlContent) return "";
  const withBreaks = String(htmlContent)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|section|article)>/gi, "\n");
  return withBreaks
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .split("\n")
    .map((line) => line.replace(/[\t\f\v ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

async function yangshipinParse(shareUrl) {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const host = url.hostname.toLowerCase();
  const isYangshipin =
    /(^|\.)yangshipin\.cn$/.test(host) || /(^|\.)yspapp\.cn$/.test(host);
  if (!isYangshipin) {
    return { code: 400, msg: "链接无效：需要央视频分享链接" };
  }

  let vid = url.searchParams.get("vid") || "";
  let articleId =
    url.searchParams.get("articleid") ||
    url.searchParams.get("articleId") ||
    url.searchParams.get("id") ||
    "";

  // 短链 yspapp.cn 用 meta refresh 跳转：抓落地页并重取参数（最多跟随 2 层）
  let pageUrl = shareUrl;
  for (let i = 0; i < 2 && !vid && !articleId; i++) {
    let html = "";
    try {
      const res = await fetch(pageUrl, { redirect: "follow", headers: BASE_HEADERS });
      if (!res.ok) {
        return { code: 400, msg: `央视频页面请求失败（HTTP ${res.status}）` };
      }
      html = await res.text();
    } catch (e) {
      return { code: 400, msg: `央视频页面请求异常：${e.message}` };
    }

    const metaUrl = extractMetaRefresh(html);
    if (metaUrl && !vid && !articleId) {
      pageUrl = new URL(metaUrl, pageUrl).href;
      try {
        const next = new URL(pageUrl);
        vid = next.searchParams.get("vid") || vid;
        articleId =
          next.searchParams.get("articleid") ||
          next.searchParams.get("articleId") ||
          next.searchParams.get("id") ||
          articleId;
      } catch {
        /* 跳转地址非法时终止 */
      }
      if (vid || articleId) break;
      continue; // 继续抓下一层页面
    }

    // 落地页 SSR 状态提取
    const meta = extractVideoMetaFromStates(html);
    if (meta?.vid) {
      vid = meta.vid;
      // 交给下方视频流流程，同时带上页面元数据
      const vod = await fetchVideoUrlByVid(vid);
      if (vod.url) {
        return {
          code: 200,
          msg: "解析成功",
          data: {
            title: meta.title || vod.title || "央视频",
            author: meta.author,
            avatar: meta.avatar,
            cover: meta.cover,
            type: "video",
            url: vod.url,
            vid,
          },
        };
      }
      return vod;
    }
    break;
  }

  if (articleId) {
    const data = await fetchArticleInfo(articleId);
    if (!data) {
      return { code: 404, msg: "央视频图文资讯接口未返回数据（文章可能已删除）" };
    }
    const head = data.head || {};
    const content = data.content || {};
    const images = (content.images || []).filter(
      (img) => typeof img === "string" && img.startsWith("http")
    );
    const audioCapsule = data.audioCapsule;
    const audioUrl =
      audioCapsule?.audioUrl ||
      (typeof audioCapsule === "string" && audioCapsule.startsWith("http")
        ? audioCapsule
        : "");

    // 文章内嵌视频（vid）尝试走播放接口
    const embeddedVids = (content.videos || [])
      .map((v) => (typeof v === "string" ? v : v?.vid))
      .filter(Boolean);
    let embeddedUrl = "";
    if (embeddedVids.length > 0) {
      const vod = await fetchVideoUrlByVid(embeddedVids[0]).catch(() => null);
      if (vod?.url) embeddedUrl = vod.url;
    }

    if (!embeddedUrl && images.length === 0 && !audioUrl) {
      return { code: 404, msg: "央视频文章中未找到可下载的媒体（视频/图集/音频）" };
    }

    const result = {
      code: 200,
      msg: "解析成功",
      data: {
        title: (head.title || "").trim() || "央视频资讯",
        author: head.source || "",
        cover: head.coverImage || images[0] || "",
        desc: cleanArticleHtml(content.content || ""),
      },
    };
    if (embeddedUrl) {
      result.data.type = "video";
      result.data.url = embeddedUrl;
    } else {
      result.data.type = "image";
      result.data.url = images[0];
      result.data.images = images;
    }
    if (audioUrl) result.data.audioUrl = audioUrl;
    return result;
  }

  if (vid) {
    const vod = await fetchVideoUrlByVid(vid);
    if (vod.url) {
      return {
        code: 200,
        msg: "解析成功",
        data: {
          title: vod.title || "央视频",
          type: "video",
          url: vod.url,
          vid,
        },
      };
    }
    // 抢救：portrait 页是 feed 流，URL vid 可能已过期（2026-12-31 实测：
    // URL vid=l00005817wl 已失效 em=62，落地页 SSR vid=l000071lxuq 正常出流）。
    // URL vid 播放失败时抓落地页取 SSR vid 重试一次（vid 不同才值得重试）。
    if (/portrait_video/.test(pageUrl)) {
      try {
        const res = await fetch(pageUrl, { redirect: "follow", headers: BASE_HEADERS });
        if (res.ok) {
          const meta = extractVideoMetaFromStates(await res.text());
          if (meta?.vid && meta.vid !== vid) {
            const rescue = await fetchVideoUrlByVid(meta.vid);
            if (rescue.url) {
              return {
                code: 200,
                msg: "解析成功",
                data: {
                  title: meta.title || rescue.title || "央视频",
                  author: meta.author,
                  avatar: meta.avatar,
                  cover: meta.cover,
                  type: "video",
                  url: rescue.url,
                  vid: meta.vid,
                },
              };
            }
          }
        }
      } catch {
        // 抢救失败沿用原失败结果
      }
    }
    return vod;
  }

  return { code: 404, msg: "央视频页面中未找到视频或文章标识" };
}

export default yangshipinParse;
