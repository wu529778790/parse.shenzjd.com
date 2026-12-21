/**
 * 美拍解析（纯函数模块，无 HTTP 边界）
 * 由 /api/meipai 路由与统一入口 /api/parse 直接函数调用；
 * 逻辑原样下沉自路由文件，行为未改动。
 */

import { decodeMeipaiVideoBs64 } from "@/lib/meipai-decode";


/**
 * 用正则从 HTML 中提取内容（替代 linkedom）
 */
function extractFromHtml(html) {
  const result = {};

  // 提取 video data-video 属性
  const videoMatch = html.match(/data-video="([^"]+)"/);
  if (videoMatch?.[1]) {
    result.videoBs64 = videoMatch[1];
  }

  // 提取封面图
  const coverMatch = html.match(/<img[^>]+src="([^"]+)"[^>]*>/g);
  if (coverMatch?.[0]) {
    const srcMatch = coverMatch[0].match(/src="([^"]+)"/);
    result.cover = srcMatch?.[1] || "";
  }

  // 提取用户名
  const userNameMatch = html.match(/class="detail-avatar"[^>]+alt="([^"]+)"/);
  if (userNameMatch?.[1]) {
    result.userName = userNameMatch[1];
  }

  // 提取用户头像
  const avatarMatch = html.match(/class="detail-avatar"[^>]+src="([^"]+)"/);
  if (avatarMatch?.[1]) {
    result.userAvatar = avatarMatch[1];
  }

  // 提取标题
  const titleMatch = html.match(/class="detail-cover-title"[^>]*>([^<]+)<\/div>/);
  if (titleMatch?.[1]) {
    result.title = titleMatch[1].trim();
  }

  return result;
}

async function meipaiParse(shareUrl) {
  let res;
  try {
    res = await fetch(shareUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.88 Safari/537.36",
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError";
    return {
      code: isTimeout ? 504 : 502,
      msg: isTimeout ? "美拍请求超时，请稍后重试" : "美拍网络请求失败，请稍后重试",
    };
  }
  const html = await res.text();

  const extracted = extractFromHtml(html);

  if (!extracted.videoBs64) {
    if (html.includes("请打开美拍APP查看")) {
      return {
        code: 400,
        msg: "该美拍视频仅支持在美拍 App 内查看，网页端未提供视频流地址",
      };
    }
    return { code: 404, msg: "无法解析美拍视频参数" };
  }

  let videoUrl;
  try {
    videoUrl = decodeMeipaiVideoBs64(extracted.videoBs64);
  } catch {
    return { code: 400, msg: "美拍地址解码失败" };
  }

  let userAvatar = extracted.userAvatar || "";
  if (userAvatar && !userAvatar.startsWith("http")) {
    userAvatar = `https:${userAvatar}`;
  }

  let coverUrl = extracted.cover || "";
  if (coverUrl.startsWith("//")) {
    coverUrl = `https:${coverUrl}`;
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: extracted.title || "",
      author: extracted.userName || "",
      avatar: userAvatar,
      cover: coverUrl,
      url: videoUrl,
    },
  };
}

export default meipaiParse;
