/**
 * 小云雀 AI（xiaoyunque.jianying.com，字节跳动剪映旗下 AI 生图/生视频平台）解析
 * （纯函数模块，无 HTTP 边界）
 * 由 /api/xiaoyunque 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与 xiaoyunque_parser.py）：
 * 1. 链接形态：分享短链 https://xiaoyunque.jianying.com/s/{code}/、
 *    落地页长链 /activities/pippit_share?inspiration_id=...&share_id=...；
 * 2. 短链自身不带参数：跟随 302 到落地页后从 query 收集全部参数；
 * 3. POST https://xiaoyunque.jianying.com/luckycat/cn/jianying/campaign/v1/pippit/share/landing_page
 *    载荷 {query_params: <落地页全部 query 参数>}，公开接口完全免 Cookie；
 * 4. 返回 page_info 多态（generate_page / inspiration_page / template_page /
 *    gugu_page 等），取命中节点下 item_list[current_index] 或 item_info；
 * 5. 图集：item_info.image_info[].image_url（字节 TOS origin_aigc 原图，无水印）；
 *    视频：item_info.video_url / video_info（云端渲染已压水印的 MP4 播放流）。
 */

const LANDING_API_URL =
  "https://xiaoyunque.jianying.com/luckycat/cn/jianying/campaign/v1/pippit/share/landing_page";

// 桌面 Chrome UA（该接口为 H5 公开接口，Python 参考实现亦用桌面 UA）
const UA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Content-Type": "application/json",
};

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);

/** 收集 URL 全部 query 参数（同名取第一个）；无参数返回 null */
export function extractQueryParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  const params = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!(k in params)) params[k] = v;
  }
  return Object.keys(params).length > 0 ? params : null;
}

/**
 * 从 page_info 中定位有效页面节点：
 * 先按已知模板键名匹配（generate/inspiration/template/share/gugu_page），
 * 再兜底取第一个含 item_info / user_info / item_list 的 dict。
 */
export function pickTargetPage(pageInfo) {
  if (!pageInfo || typeof pageInfo !== "object") return {};
  for (const key of [
    "generate_page",
    "inspiration_page",
    "template_page",
    "share_page",
    "gugu_page",
  ]) {
    const page = pageInfo[key];
    if (page && typeof page === "object") return page;
  }
  for (const val of Object.values(pageInfo)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if ("item_info" in val || "user_info" in val || "item_list" in val) return val;
    }
  }
  return {};
}

/**
 * 命中节点 → {itemInfo, userInfo}：
 * item_list 列表按 current_index 取当前条目（gugu 片单形态），非法索引回落 0；
 * 单条目形态直接取 item_info；用户信息依次从条目 author_info/user_info 与
 * 节点 user_info/author_info 兜底。
 */
export function pickCurrentItem(targetPage) {
  const page = targetPage && typeof targetPage === "object" ? targetPage : {};
  const itemList = Array.isArray(page.item_list) ? page.item_list : [];
  if (itemList.length > 0) {
    let idx = page.current_index;
    if (!Number.isInteger(idx) || idx < 0 || idx >= itemList.length) idx = 0;
    const itemInfo = itemList[idx] && typeof itemList[idx] === "object" ? itemList[idx] : {};
    const userInfo =
      itemInfo.author_info || itemInfo.user_info || page.user_info || page.author_info || {};
    return { itemInfo, userInfo: userInfo && typeof userInfo === "object" ? userInfo : {} };
  }
  const itemInfo = page.item_info && typeof page.item_info === "object" ? page.item_info : {};
  const userInfo = page.user_info || page.author_info || {};
  return { itemInfo, userInfo: userInfo && typeof userInfo === "object" ? userInfo : {} };
}

/** item_info → 无水印原图列表（image_info/images，兼容 dict、list、string 形态） */
export function collectImages(itemInfo) {
  const raw = itemInfo?.image_info ?? itemInfo?.images;
  const images = [];
  const push = (u) => {
    if (isHttpUrl(u) && !images.includes(u)) images.push(u);
  };
  if (Array.isArray(raw)) {
    for (const img of raw) {
      if (img && typeof img === "object") push(img.image_url || img.url || "");
      else if (typeof img === "string") push(img);
    }
  } else if (raw && typeof raw === "object") {
    push(raw.image_url || raw.url || "");
  }
  return images;
}

/**
 * item_info → 视频地址列表（主视频在前）：
 * 顶层 video_url/video_play_url 优先，video_info/video 兼容
 * list（dict: video_url/main_url/url 或字符串）与 dict（main_url/video_url/url）。
 */
export function collectVideos(itemInfo) {
  const videos = [];
  const push = (u) => {
    if (isHttpUrl(u) && !videos.includes(u)) videos.push(u);
  };
  const rawVideoUrl = itemInfo?.video_url || itemInfo?.video_play_url || "";
  const videoInfo = itemInfo?.video_info ?? itemInfo?.video;
  if (Array.isArray(videoInfo)) {
    for (const v of videoInfo) {
      if (v && typeof v === "object") push(v.video_url || v.main_url || v.url || "");
      else if (typeof v === "string") push(v);
    }
  } else if (videoInfo && typeof videoInfo === "object") {
    push(videoInfo.main_url || videoInfo.video_url || videoInfo.url || "");
  }
  const ordered = rawVideoUrl ? [rawVideoUrl, ...videos.filter((u) => u !== rawVideoUrl)] : videos;
  return ordered.filter(isHttpUrl);
}

/** 封面：item_info 优先，回落到 video_info（列表取首个命中）内各封面字段 */
export function pickCover(itemInfo) {
  const direct = itemInfo?.cover_url || itemInfo?.poster || itemInfo?.cover || "";
  if (isHttpUrl(direct)) return direct;
  const videoInfo = itemInfo?.video_info ?? itemInfo?.video;
  const candidates = Array.isArray(videoInfo)
    ? videoInfo.filter((v) => v && typeof v === "object")
    : videoInfo && typeof videoInfo === "object"
      ? [videoInfo]
      : [];
  for (const v of candidates) {
    const u = v.cover_url || v.poster || v.cover || "";
    if (isHttpUrl(u)) return u;
  }
  return "";
}

async function xiaoyunqueParse(shareUrl) {
  if (typeof shareUrl !== "string" || !isHttpUrl(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let parsed;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!/(^|\.)xiaoyunque\.jianying\.com$/.test(host) && !/(^|\.)xyq\.jianying\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要小云雀分享链接" };
  }

  // 短链 /s/{code}/ 不带参数：跟随 302 到落地页后重新收集 query
  let qdict = extractQueryParams(shareUrl);
  if (!qdict && parsed.pathname.includes("/s/")) {
    const target = shareUrl.endsWith("/") ? shareUrl : `${shareUrl}/`;
    try {
      const res = await fetch(target, {
        redirect: "follow",
        headers: { "User-Agent": UA_HEADERS["User-Agent"] },
      });
      if (res.ok && res.url) qdict = extractQueryParams(res.url);
    } catch {
      // 跟随失败按原链接继续
    }
  }
  if (!qdict) {
    return { code: 400, msg: "无法从链接中提取小云雀分享参数" };
  }

  // 公开落地页接口（免 Cookie）
  let payload;
  try {
    const res = await fetch(LANDING_API_URL, {
      method: "POST",
      headers: UA_HEADERS,
      body: JSON.stringify({ query_params: qdict }),
    });
    if (!res.ok) {
      return { code: 400, msg: `小云雀接口请求失败（HTTP ${res.status}）` };
    }
    payload = await res.json();
  } catch (e) {
    return { code: 400, msg: `小云雀接口请求异常：${e.message}` };
  }

  if (payload?.err_no !== 0) {
    return {
      code: 404,
      msg: `小云雀内容解析失败${payload?.err_tips ? `：${payload.err_tips}` : "（可能已删除或分享失效）"}`,
    };
  }

  const targetPage = pickTargetPage(payload?.data?.page_info);
  const { itemInfo, userInfo } = pickCurrentItem(targetPage);
  const images = collectImages(itemInfo);
  const videos = collectVideos(itemInfo);
  if (videos.length === 0 && images.length === 0) {
    return { code: 404, msg: "小云雀作品中未找到可下载的媒体（图片或视频）" };
  }

  const title = typeof itemInfo?.title === "string" ? itemInfo.title : "";
  const desc = typeof itemInfo?.desc === "string" ? itemInfo.desc : "";
  const cover = pickCover(itemInfo);

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "小云雀作品",
      desc: desc || undefined,
      type: videos.length > 0 ? "video" : "image",
      author: userInfo.nick_name || userInfo.nickname || "",
      avatar: userInfo.avatar_url || userInfo.avatar || "",
      cover: cover || images[0] || "",
      url: videos[0] || images[0],
      videos:
        videos.length > 1
          ? videos.map((u, i) => ({ title: i === 0 ? undefined : `备选流 ${i}`, url: u }))
          : undefined,
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default xiaoyunqueParse;
