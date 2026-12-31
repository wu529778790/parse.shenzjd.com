/**
 * 快影（Kwaiying）解析（纯函数模块，无 HTTP 边界）
 * 由 /api/kwaiying 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与开源实现，免 Cookie）：
 * 1. 提取模板 ID：share.kwaiying.com 分享页 Query 的 id / templateId
 *    （缺失时用 (?:id|templateId|template_id)=(\d+) 兜底正则）；
 * 2. 动态计算客户端签名：把混淆密钥 yiuhjkbvhbjisjchgdnx38uejd 逐字符转
 *    十六进制拼接，剔除 [a-fA-F] 后取前 16 位数字为大整数 a，
 *    s = (a ^ timestamp) | a，sign = MD5(str(nonce ^ s))；
 *    timestamp 为毫秒，nonce 为 12 位随机数；
 * 3. GET https://api.kmovie.gifshow.com/rest/n/kmovie/app/resource/getTemplateById
 *    （query: templateId/timestamp/nonce/sign，UA + Origin/Referer 快影分享页），
 *    result===1 时 resource 含无水印 videoUrl、templateBean 封面/文案、
 *    user 创作者信息与 music 背景原声。
 */

import { createHash } from "node:crypto";

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const DETAIL_API =
  "https://api.kmovie.gifshow.com/rest/n/kmovie/app/resource/getTemplateById";
const SIGN_KEY = "yiuhjkbvhbjisjchgdnx38uejd";

/**
 * 生成快影 OpenAPI 签名参数（timestamp/nonce 可注入以便确定性单测）。
 * 与 Python 参考实现逐位对齐：大整数运算用 BigInt，避免 16 位数字溢出。
 */
export function generateKwaiyingSign(nowMs, nonce) {
  const hexStr = [...SIGN_KEY].map((c) => c.charCodeAt(0).toString(16)).join("");
  const digitsOnly = hexStr.replace(/[a-fA-F]/g, "").slice(0, 16);
  const a = BigInt(digitsOnly || "0");
  const s = (a ^ BigInt(nowMs)) | a;
  const signVal = createHash("md5")
    .update(String(BigInt(nonce) ^ s), "utf8")
    .digest("hex");
  return { timestamp: nowMs, nonce, sign: signVal };
}

/** 从 URL 中提取模板 ID（Query id / templateId 优先，正则兜底） */
export function extractKwaiyingTemplateId(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    parsed = null;
  }
  const id = parsed?.searchParams.get("id") || parsed?.searchParams.get("templateId") || "";
  if (id) return id;
  const m = /(?:id|templateId|template_id)=(\d+)/.exec(urlStr || "");
  return m ? m[1] : "";
}

/** 从 resource 中汇总媒体与作者信息 */
export function pickKwaiyingResource(resource) {
  const templateBean = resource?.templateBean || {};
  const user = resource?.user || {};
  const iconList = Array.isArray(user.iconUrlList) ? user.iconUrlList : [];
  const music = resource?.music || {};
  const videoUrl = typeof resource?.videoUrl === "string" ? resource.videoUrl : "";
  return {
    videoUrl,
    title:
      (typeof resource?.name === "string" && resource.name) ||
      (typeof templateBean.description === "string" && templateBean.description) ||
      "快影模板",
    desc: typeof templateBean.description === "string" ? templateBean.description : "",
    cover: templateBean.coverUrl || templateBean.coverWebPUrl || "",
    author: typeof user.nickName === "string" ? user.nickName : "",
    avatar: typeof iconList[0] === "string" ? iconList[0] : "",
    audioUrl:
      (typeof music.url === "string" && music.url) ||
      (typeof music.playUrl === "string" && music.playUrl) ||
      "",
  };
}

async function kwaiyingParse(shareUrl) {
  if (typeof shareUrl !== "string" || !/^https?:\/\//i.test(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }
  let host = "";
  try {
    host = new URL(shareUrl).hostname.toLowerCase();
  } catch {
    return { code: 400, msg: "链接无效" };
  }
  if (!/(^|\.)kwaiying\.com$/.test(host)) {
    return { code: 400, msg: "链接无效：需要快影分享链接" };
  }

  const templateId = extractKwaiyingTemplateId(shareUrl);
  if (!templateId) {
    return { code: 400, msg: "无法从链接中提取快影模板 ID" };
  }

  const { timestamp, nonce, sign } = generateKwaiyingSign(
    Date.now(),
    100000000000 + Math.floor(Math.random() * 899999999999)
  );
  const query = new URLSearchParams({
    templateId,
    timestamp: String(timestamp),
    nonce: String(nonce),
    sign,
  });

  let json;
  try {
    const res = await fetch(`${DETAIL_API}?${query}`, {
      headers: {
        "User-Agent": MOBILE_UA,
        Origin: "https://share.kwaiying.com",
        Referer: shareUrl,
      },
    });
    if (!res.ok) {
      return { code: 400, msg: `快影接口请求失败（HTTP ${res.status}）` };
    }
    json = await res.json();
  } catch (e) {
    return { code: 400, msg: `快影接口请求异常：${e.message}` };
  }

  const resource = json?.result === 1 ? json.resource : null;
  if (!resource || typeof resource !== "object") {
    return { code: 404, msg: "快影模板不存在或已下架" };
  }

  const media = pickKwaiyingResource(resource);
  if (!media.videoUrl) {
    return { code: 404, msg: "快影内容中未找到可下载的视频" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: media.title,
      desc: media.desc || undefined,
      author: media.author,
      avatar: media.avatar,
      cover: media.cover,
      type: "video",
      url: media.videoUrl,
      audioUrl: media.audioUrl || undefined,
    },
  };
}

export default kwaiyingParse;
