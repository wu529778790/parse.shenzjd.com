/**
 * 闲鱼（Goofish/Xianyu）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/xianyu 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 链接形态：e.tb.cn / m.tb.cn 淘口令短链（页面内 var url 跳转）、
 *    goofish.com/item?itemId=、h5.m.goofish.com/item?id=、
 *    item.taobao.com / 2.taobao.com item.htm?id=；
 * 2. 闲鱼 H5 MTOP 网关（h5api.m.goofish.com）双层握手：
 *    首轮 sign=dummy 请求换取 _m_h5_tk 临时令牌，再以
 *    md5(token + "&" + t + "&" + appKey + "&" + data) 计算动态签名二次请求；
 * 3. 一级接口 mtop.taobao.idle.item.info（AppKey 12574478，免风控）：
 *    提取标题/详情文案/标价/高清图集（img.alicdn.com，清洗 _NxN 裁剪后缀）；
 * 4. 二级接口 mtop.taobao.idle.awesome.detail（非阻塞补充）：
 *    补充卖家昵称（flowData.floating / sellerDO.nick）与视频直链（深度查找），
 *    遭遇风控静默跳过，不影响图文主流程；
 * 5. 业务失败码：FAIL_BIZ_ITEM_DEL_NOT_FOUND / FAIL_BIZ_ITEM_QUERY_FAILED
 *    → 宝贝已删除/下架（404）；RGV587_ERROR → 阿里霸下 WAF 风控（403）。
 */

import { createHash } from "node:crypto";
import { DEFAULT_MOBILE_UA } from "@/lib/default-mobile-ua";

const MTOP_APP_KEY = "12574478";
const MTOP_HEADERS = {
  "User-Agent": DEFAULT_MOBILE_UA,
  Referer: "https://h5.m.goofish.com/",
  Accept: "application/json",
};
const SHORT_LINK_HEADERS = { "User-Agent": DEFAULT_MOBILE_UA, Referer: "https://e.tb.cn/" };

/** 识别闲鱼/淘宝链接中的商品 ID 与标价（识别不到返回 null） */
export function detectItemId(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  const itemId =
    parsed.searchParams.get("itemId") ||
    parsed.searchParams.get("item_id") ||
    parsed.searchParams.get("id") ||
    "";
  if (!itemId) return null;
  return { itemId, price: parsed.searchParams.get("price") || "" };
}

/** 提取短链跳转页内联变量 var url = '...' 中的目标地址（取不到返回 null） */
export function extractShortLinkTarget(html) {
  const m = (html || "").match(/var\s+url\s*=\s*'([^']+)'/);
  return m ? m[1] : null;
}

/** 清洗 alicdn 图片地址：补协议并去掉 _800x800jpg 之类的裁剪后缀，还原原图 */
export function cleanImageUrl(url) {
  let u = String(url || "");
  if (!u) return "";
  if (u.startsWith("//")) u = `https:${u}`;
  else if (u.startsWith("http://")) u = `https://${u.slice(7)}`;
  return u.replace(/_[0-9]+x[0-9]+[a-z0-9]*\.(jpg|png|webp)$/i, "");
}

/** 计算 MTOP 动态签名：md5(token + "&" + t + "&" + appKey + "&" + data) */
export function mtopSign(token, t, appKey, data) {
  return createHash("md5")
    .update(`${token}&${t}&${appKey}&${data}`, "utf8")
    .digest("hex");
}

/** 从响应 Set-Cookie 中读取 _m_h5_tk 临时令牌完整值（取不到返回空串） */
export function readMtopToken(response) {
  let cookies = [];
  if (typeof response?.headers?.getSetCookie === "function") {
    cookies = response.headers.getSetCookie();
  } else {
    const single = response?.headers?.get("set-cookie");
    if (single) cookies = [single];
  }
  for (const c of cookies) {
    const m = String(c).match(/(?:^|;\s*)_m_h5_tk=([^;]+)/);
    if (m) return m[1];
  }
  return "";
}

/** 提取 awesome.detail 数据中的卖家昵称，优先未脱敏昵称 */
export function extractSellerNick(data) {
  if (!data || typeof data !== "object") return "";
  const sellerDo = data.sellerDO;
  const fallbackNick =
    sellerDo && typeof sellerDo === "object" ? sellerDo.nick || "" : "";

  const floating = data.flowData?.floating;
  if (floating && typeof floating === "object") {
    for (const comp of Array.isArray(floating.components) ? floating.components : []) {
      const compData = comp?.data;
      if (compData && typeof compData === "object") {
        const nick = compData.nick || compData.userNick || "";
        if (typeof nick === "string" && nick && !nick.includes("*")) return nick;
      }
    }
  }
  return fallbackNick;
}

/** 递归查找数据中的视频直链（videoUrl / mainVideoUrl / video_url / video） */
export function findVideoUrl(value) {
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findVideoUrl(item);
      if (found) return found;
    }
    return "";
  }
  for (const [key, child] of Object.entries(value)) {
    if (
      ["videoUrl", "mainVideoUrl", "video_url", "video"].includes(key) &&
      typeof child === "string" &&
      child.startsWith("http")
    ) {
      return child;
    }
    const found = findVideoUrl(child);
    if (found) return found;
  }
  return "";
}

/** 归一化 http/协议相对地址为 https */
function toHttpsUrl(url) {
  let u = String(url || "");
  if (!u) return "";
  if (u.startsWith("//")) return `https:${u}`;
  if (u.startsWith("http://")) return `https://${u.slice(7)}`;
  return u;
}

/**
 * 单次 MTOP 接口调用（握手 + 签名）。
 * tokenProvider 用于把首轮握手响应里的令牌传给二次签名请求，便于测试注入。
 */
async function callMtop(api, dataStr, firstRoundToken = "") {
  const gateway = `https://h5api.m.goofish.com/h5/${api}/1.0/`;
  const baseParams = {
    jsv: "2.7.3",
    appKey: MTOP_APP_KEY,
    api,
    v: "1.0",
    type: "originaljson",
    dataType: "json",
  };
  const buildUrl = (t, sign) =>
    `${gateway}?${new URLSearchParams({ ...baseParams, t, sign, data: dataStr })}`;

  let token = firstRoundToken;
  let fullCookie = "";
  // 首轮握手：换取 _m_h5_tk 临时令牌
  try {
    const t1 = String(Date.now());
    const hello = await fetch(buildUrl(t1, "dummy"), { headers: MTOP_HEADERS });
    fullCookie = readMtopToken(hello);
    token = token || fullCookie.split("_")[0];
  } catch {
    // 握手失败继续走无 Cookie 的签名请求
  }

  const t2 = String(Date.now());
  const sign = mtopSign(token, t2, MTOP_APP_KEY, dataStr);
  const headers = { ...MTOP_HEADERS };
  if (fullCookie) headers.Cookie = `_m_h5_tk=${fullCookie}`;

  const res = await fetch(buildUrl(t2, sign), { headers });
  if (!res.ok) return null;
  try {
    const json = await res.json();
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

/** 解析 item.info 返回：成功给出图文，失败给出业务码（terminal / risk） */
function parseItemInfoResult(result) {
  if (!result) return { empty: true };
  const ret = Array.isArray(result.ret) && result.ret.length > 0 ? String(result.ret[0]) : "";
  if (
    ret.includes("FAIL_BIZ_ITEM_DEL_NOT_FOUND") ||
    ret.includes("FAIL_BIZ_ITEM_QUERY_FAILED")
  ) {
    return { terminal: "该宝贝不存在或已被卖家删除/下架" };
  }
  if (ret.includes("RGV587_ERROR")) {
    return { risk: "触发闲鱼风控（RGV587），请稍后重试" };
  }
  const data = result.data && typeof result.data === "object" ? result.data : {};
  const images = (Array.isArray(data.imageInfos) ? data.imageInfos : [])
    .map((info) => (info && typeof info === "object" ? cleanImageUrl(info.url) : ""))
    .filter(Boolean);
  return {
    title: typeof data.title === "string" ? data.title : "",
    desc: typeof data.description === "string" ? data.description : "",
    price: data.reservePrice != null ? String(data.reservePrice) : "",
    images,
    cover: cleanImageUrl(data.absoluteMajorPicture || images[0] || ""),
  };
}

async function xianyuParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }

  let pageUrl = shareUrl;
  let itemId = "";
  let price = "";

  // 直接长链：从查询参数拿 itemId
  const direct = detectItemId(shareUrl);
  if (direct) {
    itemId = direct.itemId;
    price = direct.price;
  }

  // 短链：请求跳转页，从内联 var url 中提取目标商品地址
  if (!itemId) {
    let pageHtml = "";
    try {
      const res = await fetch(pageUrl, {
        redirect: "follow",
        headers: SHORT_LINK_HEADERS,
      });
      if (res.ok && res.url) pageUrl = res.url;
      pageHtml = await res.text();
    } catch {
      // 短链抓取失败时按原 URL 继续尝试
    }

    const target = extractShortLinkTarget(pageHtml);
    const fromTarget = target ? detectItemId(target) : null;
    if (fromTarget) {
      itemId = fromTarget.itemId;
      price = fromTarget.price;
    } else {
      const fromPageUrl = detectItemId(pageUrl);
      if (fromPageUrl) {
        itemId = fromPageUrl.itemId;
        price = fromPageUrl.price;
      }
    }
  }
  if (!itemId) {
    return { code: 400, msg: "链接无效：无法从闲鱼分享链接中提取商品 ID" };
  }

  const dataStr = JSON.stringify({ itemId: String(itemId) });

  // 一级接口：mtop.taobao.idle.item.info（免风控核心）
  const infoResult = parseItemInfoResult(
    await callMtop("mtop.taobao.idle.item.info", dataStr).catch(() => null)
  );
  if (infoResult.terminal) {
    return { code: 404, msg: infoResult.terminal };
  }
  if (infoResult.risk) {
    return { code: 403, msg: `${infoResult.risk}（可配置闲鱼登录 Cookie 后重试）` };
  }

  // 二级接口：mtop.taobao.idle.awesome.detail 补充卖家昵称与视频直链（非阻塞）
  let author = "";
  let videoUrl = "";
  try {
    const awesome = await callMtop("mtop.taobao.idle.awesome.detail", dataStr);
    const data = awesome?.data && typeof awesome.data === "object" ? awesome.data : {};
    author = extractSellerNick(data);
    videoUrl = toHttpsUrl(findVideoUrl(data));
  } catch {
    // 补充接口受风控限制时静默跳过
  }

  const { title, desc, price: apiPrice, images, cover } = infoResult;
  if (!title && images.length === 0 && !videoUrl) {
    return { code: 404, msg: "未在闲鱼商品接口中获取到可下载的媒体（宝贝可能已删除）" };
  }

  const finalPrice = apiPrice || price;
  const fallbackTitle = finalPrice
    ? `闲鱼商品 (商品ID: ${itemId}, 标价: ¥${finalPrice})`
    : `闲鱼商品 (商品ID: ${itemId})`;

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || fallbackTitle,
      desc: desc || undefined,
      author: author || "",
      avatar: "",
      cover: cover || images[0] || "",
      type: videoUrl ? "video" : "image",
      url: videoUrl || images[0] || "",
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default xianyuParse;
