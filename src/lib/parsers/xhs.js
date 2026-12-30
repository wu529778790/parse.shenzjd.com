/**
 * 小红书解析（纯函数模块，无 HTTP 边界）
 * 由 /api/xhs 路由与统一入口 /api/parse 直接函数调用；
 * 逻辑原样下沉自路由文件，行为未改动。
 */

import { logger, DELETED_CONTENT_MSG } from "@/lib/api-utils";

/**
 * 调试明细日志：生产环境默认静默（线上容器日志里这些明细既刷噪音，
 * 也把解析链路细节泄到了日志里）；排查时临时设 XHS_DEBUG=1 打开。
 */
const XHS_DEBUG =
  process.env.XHS_DEBUG === "1" || process.env.NODE_ENV !== "production";

function debugLog(...args) {
  if (XHS_DEBUG) console.log("[xhs]", ...args);
}


/**
 * 小红书 H5 UA：**必须用移动端**。
 *
 * 2026-09-23 实测：同一篇笔记，桌面 Chrome/Edge UA 请求笔记页会被强制 302 到
 * /login?redirectPath=...（服务端出口 IP 无登录态一律如此），换了 redirectPath
 * 重试仍是登录页 → 线上 4 次全部报 403「该笔记需要登录小红书后才能查看」；
 * 同一 IP 换成 iPhone Safari UA 立刻拿到 200 + 完整 __INITIAL_STATE__
 * （noteData.data.noteData，含 video.media.stream 的 h264 backupUrls/masterUrl）。
 * xhslink 短链同理：移动 UA 下 302 直达笔记页而不是登录页。
 *
 * 移动端 UA 是「无需 Cookie 即可解析」的关键，不要为了「像浏览器」改回桌面 UA。
 */
const XHS_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

/** 网页端登录 Cookie（可选）：形如 `web_session=xxx; a1=xxx`，配了才带 */
function xhsCookie() {
  return (process.env.XHS_COOKIE || "").trim();
}

/** 统一构造请求头：移动 UA + 可选 Cookie（短链与重定向两处共用） */
function xhsHeaders(extra = {}) {
  const headers = {
    "User-Agent": XHS_USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    ...extra,
  };
  const cookie = xhsCookie();
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function output(code, msg, data = []) {
  return {
    code,
    msg,
    data,
  };
}

function normalizeXhsUrl(url) {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase();
    // xhslink.com / xhslink.cn 短链统一走 https
    if (["xhslink.com", "xhslink.cn"].includes(host) && u.protocol === "http:") {
      u.protocol = "https:";
      return u.toString();
    }
    // red_video 页（视频笔记独立路径）的 SSR 不下发笔记数据：__INITIAL_STATE__
    // 里 noteData.data 为空（2026-12-30 线上 2 次「数据结构不匹配」实锤）。
    // 同一笔记走 /explore/<id> 会被 302 到 /discovery/item/<id>，页面带完整
    // noteData（含 video.media.stream）。保留 xsec_token 等参数，仅改写路径。
    const m = u.pathname.match(/^\/red_video\/([0-9a-zA-Z]+)\/?$/);
    if (m && isXhsPageHost(host)) {
      u.pathname = `/explore/${m[1]}`;
      return u.toString();
    }
  } catch {
    /* ignore */
  }
  return url.trim();
}

/**
 * 短链与笔记页：手动跟随重定向，兼容 xhslink.com 的 o/ 短链。
 * 小红书对部分分享链接（或无 Cookie 的服务器请求）会强制 302 到
 * /login?redirectPath=<真实笔记页>；此时提取 redirectPath 直接请求
 * 真实笔记页重试，避免把登录页当笔记页解析。
 */
async function fetchXhsNoteHtml(url) {
  const target = normalizeXhsUrl(url);
  const { html, finalUrl } = await fetchWithRedirects(target);
  if (isLoginUrl(finalUrl)) {
    const realNoteUrl = extractRedirectPath(finalUrl);
    if (realNoteUrl) {
      const retry = await fetchWithRedirects(realNoteUrl);
      // 重试后仍是登录页 → 该笔记确实需要登录态，交由上层给出明确提示
      if (!isLoginUrl(retry.finalUrl)) {
        return retry;
      }
      return { html: retry.html, finalUrl: retry.finalUrl, loginRequired: true };
    }
    return { html, finalUrl, loginRequired: true };
  }
  return { html, finalUrl };
}

function isLoginUrl(url) {
  try {
    const u = new URL(url);
    return isXhsPageHost(u.hostname) && /^\/login$/.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * 小红书笔记页域名：国内站 xiaohongshu.com 与海外站 rednote.com。
 * 2026-12 线上实证：从本服务（新加坡）出口访问 www.xiaohongshu.com/discovery/item/…
 * 会被 302 到 www.rednote.com 的同一路径，最终 URL 落在 rednote.com 上——
 * 所有按 finalUrl 判断域名的地方必须同时认这两个域名，否则针对 xiaohongshu.com
 * 写的识别（登录页 / 风控页 / 缺 noteId）在 rednote.com 上全部漏到兜底报错。
 */
function isXhsPageHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return (
    h === "xiaohongshu.com" ||
    h.endsWith(".xiaohongshu.com") ||
    h === "rednote.com" ||
    h.endsWith(".rednote.com")
  );
}

function isXhsPageUrl(url) {
  try {
    return isXhsPageHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * 风控 / 失效页：最终落在 /404/sec_<token>（国内站与 rednote.com 上形态一致）。
 * 页面带 __INITIAL_STATE__ 但没有任何笔记数据。
 */
function isXhsRiskControlUrl(url) {
  try {
    const u = new URL(url);
    return isXhsPageHost(u.hostname) && u.pathname.startsWith("/404/sec_");
  } catch {
    return false;
  }
}

function extractRedirectPath(loginUrl) {
  try {
    const u = new URL(loginUrl);
    const redirect = u.searchParams.get("redirectPath");
    if (redirect && /^https?:\/\//.test(redirect)) return redirect;
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchWithRedirects(target) {
  // 第一步：请求短链，手动处理重定向
  let response = await fetch(target, {
    headers: xhsHeaders(),
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });

  // 手动跟随重定向（最多跟 5 次）
  let redirectCount = 0;
  const maxRedirects = 5;
  while (
    redirectCount < maxRedirects &&
    [301, 302, 303, 307, 308].includes(response.status)
  ) {
    const location = response.headers.get("location");
    if (!location) break;
    const nextUrl = new URL(location, response.url).toString();
    redirectCount++;
    response = await fetch(nextUrl, {
      // 带上 Referer 避免被拦截
      headers: xhsHeaders({ Referer: response.url }),
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
  }

  const html = await response.text();
  return { html, finalUrl: response.url };
}

// 安全地获取嵌套属性
function safeGet(obj, path) {
  try {
    return path.split(".").reduce((current, key) => {
      if (current && typeof current === "object" && key in current) {
        return current[key];
      }
      return null;
    }, obj);
  } catch {
    return null;
  }
}

/**
 * 新版笔记页：note.currentNoteId + note.noteDetailMap[id].note
 * 旧版：noteData.data.noteData 等
 */
function resolveNotePayload(decoded) {
  // 新版结构：note.noteDetailMap
  const noteId = safeGet(decoded, "note.currentNoteId");
  const detailMap = safeGet(decoded, "note.noteDetailMap");
  if (noteId && detailMap && typeof detailMap === "object") {
    const entry = detailMap[noteId];
    if (entry?.note && typeof entry.note === "object") {
      return entry.note;
    }
    // 有些版本 note 直接挂在 entry 下
    if (entry && typeof entry === "object" && entry.title) {
      return entry;
    }
  }

  // 旧版结构
  return (
    safeGet(decoded, "noteData.data.noteData") ||
    safeGet(decoded, "note.data") ||
    safeGet(decoded, "noteDetail.data") ||
    safeGet(decoded, "data.noteData") ||
    // 更多兜底路径
    safeGet(decoded, "note.noteDetailMap")?.[noteId]?.note ||
    safeGet(decoded, "note.noteDetailMap")?.[noteId] ||
    safeGet(decoded, "note") ||
    null
  );
}

function extractInitialStateJson(html) {
  // 取到下一个 </script>，避免对大段 JSON 做错误的非贪婪 `}` 截断
  const re = /window\.__INITIAL_STATE__\s*=\s*(.*?)<\/script>/is;
  const m = html.match(re);
  if (m?.[1]) {
    return m[1].trim();
  }
  // 兼容旧版 script 标签格式
  const legacy =
    /<script>\s*window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/i.exec(
      html
    );
  if (legacy?.[1]) {
    return legacy[1].trim();
  }
  // 兼容单行 script 格式
  const inline =
    /<script[^>]*>\s*window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/i.exec(
      html
    );
  return inline?.[1]?.trim() ?? null;
}

/**
 * 把第三方图片 URL 包成站内代理路径，绕过 Referer 防盗链
 * （如小红书 sns-webpic 只允许 Referer: xiaohongshu.com）。
 * 视频不代理（耗资源），仅图片走 /api/image。
 */
function proxifyImage(url) {
  if (!url) return "";
  return `/api/image?url=${encodeURIComponent(url)}`;
}

/**
 * 2026-10-20 实测：小红书给匿名移动 H5 通道的 1080p 详情图（!h5_1080jpg
 * 变体）加了居中「小红书」服务端水印，同 fileId 的 sns-img-* 域名直链无水印。
 * 算法参考 14790897/XHS-HD-RESOLVER（GitHub）：
 *   imageList[i].fileId（含 notes_pre_post/ 等路径前缀）
 *   → https://sns-img-hw.xhscdn.com/<fileId>?imageView2/2/w/1080/format/jpg
 * 返回无水印 1080p JPG。签名直链的后缀绑定签名（换后缀 403）、裸 fileId 404，
 * 必须带路径前缀 + imageView2 参数。
 */
function buildCleanImageUrl(img) {
  const fileId = typeof img?.fileId === "string" ? img.fileId.trim() : "";
  if (!fileId) return "";
  return `https://sns-img-hw.xhscdn.com/${fileId}?imageView2/2/w/1080/format/jpg`;
}

/**
 * 探活无水印直链（只探首图一次，避免逐张 HEAD 拖慢解析）。
 * 探活失败（CDN 策略变动/节点不可用）返回 false，调用方回退原带水印链路。
 */
async function isCleanImageUrlAlive(url) {
  try {
    const head = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(5000),
    });
    return head.ok;
  } catch {
    return false;
  }
}

/**
 * 为整个 imageList 生成图片 URL 列表：优先无水印直链（首图探活通过时），
 * 否则回退 H5 带水印变体（保底可用）。
 * 返回 { images: string[], cover: string }，均为站内代理路径。
 */
async function buildXhsImageUrls(imageList) {
  const fallbackList = [];
  for (const img of imageList) {
    if (!img || typeof img !== "object") continue;
    const imageUrl = (
      img.urlDefault ||
      img.url ||
      safeGet(img, "infoList.0.url") ||
      ""
    ).replace(/^http:/i, "https:");
    if (imageUrl) fallbackList.push(imageUrl);
  }

  const firstClean = buildCleanImageUrl(imageList.find((i) => i?.fileId));
  if (firstClean && (await isCleanImageUrlAlive(firstClean))) {
    const images = imageList
      .map((img) => buildCleanImageUrl(img))
      .filter(Boolean)
      .map(proxifyImage);
    if (images.length > 0) {
      return { images, cover: images[0], clean: true };
    }
  }

  const images = fallbackList.map(proxifyImage);
  return { images, cover: images[0] || "", clean: false };
}

/**
 * 选取稳定可用的视频直链。
 * backupUrls 为裸直链（无短时效签名，长期有效），优先使用；
 * masterUrl 带约 30 分钟签名，仅作兜底。
 * 统一转 https，避免 https 站点下 http 直链的 mixed content 问题。
 */
async function pickStableVideoUrl(entry) {
  if (!entry || typeof entry !== "object") return null;

  const toHttps = (u) => (u ? u.replace(/^http:/i, "https:") : u);

  const candidates = [];
  if (Array.isArray(entry.backupUrls)) {
    for (const u of entry.backupUrls) {
      if (u) candidates.push(toHttps(u));
    }
  }
  if (entry.masterUrl) candidates.push(toHttps(entry.masterUrl));

  // HEAD 轻量验证可用性（部分 CDN 节点 404，如 bak-v6），取第一个可用的
  for (const u of candidates) {
    try {
      const head = await fetch(u, {
        method: "HEAD",
        signal: AbortSignal.timeout(5000),
      });
      if (head.ok) return u;
    } catch {
      /* try next */
    }
  }
  return null;
}

async function xhs(url) {
  try {
    const { html, finalUrl, loginRequired } = await fetchXhsNoteHtml(url);

    debugLog("finalUrl:", finalUrl);
    debugLog("html length:", html?.length || 0);

    // 已删除/不可见笔记：小红书会把短链重定向到 /explore 并附带 undertake_note_error
    // 参数（值如「该内容暂时无法查看」）。这是确定失败，直接明确告知已删除，
    // 不进入页面解析（此时页面里也不会有目标笔记的媒体数据）
    if (finalUrl.includes("undertake_note_error=")) {
      return output(404, DELETED_CONTENT_MSG);
    }

    // 短链被强制跳到登录页且重试真实笔记地址后仍被拦：
    // 该笔记需要登录态才能查看，明确提示而不是笼统的「数据结构不匹配」
    if (loginRequired || isLoginUrl(finalUrl)) {
      debugLog("需要登录态，无法解析:", finalUrl);
      return output(
        403,
        "该笔记需要登录小红书后才能查看，暂无法解析，可尝试在 App 内重新分享"
      );
    }

    // 风控 / 失效页（/404/sec_<token>）：页面带 __INITIAL_STATE__ 却没有任何笔记数据，
    // 不识别会一路落到最后的「数据结构不匹配」（2026-12-23 线上 7 次）。
    // 线上抽样：分享时间较早的链接会落到这里，重新分享的链接正常——按失效引导用户重新分享
    if (isXhsRiskControlUrl(finalUrl)) {
      debugLog("命中小红书风控/失效页:", finalUrl);
      return output(
        400,
        "该分享链接已失效或被小红书限制访问，请在小红书 App 内重新打开笔记，点「分享 → 复制链接」后再试"
      );
    }

    if (!html) {
      return output(400, "请求失败，未获取到页面内容");
    }

    // 链接指向发现页/首页（/explore 无 noteId）或用户主页（/user/profile/...）：
    // 2026-12 线上 6 次用户贴了 `xiaohongshu.com/explore?secondshare=...`（漏掉路径里的 noteId），
    // 明确提示缺少笔记 ID，而不是报笼统的「数据结构不匹配」。
    try {
      const parsedFinal = new URL(finalUrl);
      if (
        isXhsPageHost(parsedFinal.hostname) &&
        (/^\/explore\/?$/.test(parsedFinal.pathname) ||
          /^\/user\/profile\/[^/]+\/?$/.test(parsedFinal.pathname))
      ) {
        return output(
          400,
          "该链接缺少笔记 ID（可能是小红书首页或用户主页），请打开具体笔记后重新复制链接"
        );
      }
    } catch {
      /* ignore */
    }

    // 检查是否被小红书拦截或跳转到了非笔记页
    if (
      (finalUrl.includes("xhslink.com") || finalUrl.includes("xhslink.cn")) &&
      !html.includes("__INITIAL_STATE__")
    ) {
      return output(
        400,
        "短链重定向失败，请尝试复制小红书 App 内的分享链接"
      );
    }

    if (
      !isXhsPageUrl(finalUrl) &&
      !html.includes("__INITIAL_STATE__")
    ) {
      return output(
        400,
        "无法打开小红书笔记页，请确认短链有效或使用 App 分享链接"
      );
    }

    let jsonRaw = extractInitialStateJson(html);
    if (!jsonRaw) {
      // 尝试打印 HTML 片段帮助调试
      debugLog("HTML preview:", html.substring(0, 500));
      return output(400, "未找到页面数据，小红书可能更新了页面结构");
    }

    jsonRaw = jsonRaw.replace(/undefined/g, "null");

    let decoded;
    try {
      decoded = JSON.parse(jsonRaw);
    } catch (e) {
      debugLog("JSON parse error:", e.message);
      return output(400, "JSON数据解析失败");
    }

    if (!decoded || typeof decoded !== "object") {
      return output(400, "数据格式错误");
    }

    const noteData = resolveNotePayload(decoded);

    if (!noteData || typeof noteData !== "object") {
      debugLog("decoded keys:", Object.keys(decoded));
      return output(400, "数据结构不匹配，请检查链接是否为有效的小红书内容");
    }

    // 安全地构建基础数据
    const data = {
      author:
        safeGet(noteData, "user.nickName") ||
        safeGet(noteData, "user.nickname") ||
        safeGet(noteData, "user.name") ||
        "",
      authorID:
        safeGet(noteData, "user.userId") || safeGet(noteData, "user.id") || "",
      title: noteData.title || "",
      desc: noteData.desc || noteData.description || "",
      avatar:
        safeGet(noteData, "user.avatar") ||
        safeGet(noteData, "user.avatarUrl") ||
        "",
    };

    // 检查视频URL
    let videoUrl = null;
    const videoStream = safeGet(noteData, "video.media.stream");

    if (videoStream && typeof videoStream === "object") {
      // h264 优先（浏览器兼容性最好），h265 兜底；均优先取裸直链
      const h264List = videoStream.h264;
      if (Array.isArray(h264List) && h264List.length > 0 && h264List[0]) {
        videoUrl = await pickStableVideoUrl(h264List[0]);
      }
      if (!videoUrl) {
        const h265List = videoStream.h265;
        if (Array.isArray(h265List) && h265List.length > 0 && h265List[0]) {
          videoUrl = await pickStableVideoUrl(h265List[0]);
        }
      }
    }

    if (videoUrl) {
      debugLog("videoUrl:", videoUrl);
      // 视频内容
      data.cover = "";
      const imageList = noteData.imageList;
      if (Array.isArray(imageList) && imageList.length > 0 && imageList[0]) {
        const first = imageList[0];
        const cleanCover = buildCleanImageUrl(first);
        const fallbackCover = (
          first.urlDefault ||
          first.url ||
          safeGet(first, "infoList.0.url") ||
          ""
        ).replace(/^http:/i, "https:");
        if (cleanCover && (await isCleanImageUrlAlive(cleanCover))) {
          data.cover = proxifyImage(cleanCover);
        } else if (fallbackCover) {
          data.cover = proxifyImage(fallbackCover);
        }
      }
      data.url = videoUrl;
      data.type = "video";
      return output(200, "解析成功", data);
    }

    // 检查图片内容
    const imageList = noteData.imageList;
    if (Array.isArray(imageList) && imageList.length > 0) {
      const { images, cover, clean } = await buildXhsImageUrls(imageList);

      if (images.length > 0) {
        data.cover = cover;
        data.images = images;
        data.type = "image";
        if (!clean) {
          debugLog("无水印直链不可用，回退 H5 带水印变体");
        }
        return output(200, "解析成功", data);
      }
    }

    return output(404, DELETED_CONTENT_MSG);
  } catch (error) {
    logger.error("xhs parse error:", error);
    if (error?.name === "TimeoutError") {
      return output(504, "小红书请求超时，请稍后重试");
    }
    return output(502, "小红书网络请求失败，请稍后重试");
  }
}

export default xhs;
