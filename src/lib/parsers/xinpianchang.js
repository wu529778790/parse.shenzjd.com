/**
 * 新片场解析（纯函数模块，无 HTTP 边界）
 * 由 /api/xinpianchang 路由与统一入口 /api/parse 直接函数调用；
 * 逻辑原样下沉自路由文件，行为未改动。
 */

/**
 * 用正则从 HTML 中提取内容（替代 linkedom）
 */
function extractFromHtml(html) {
  const result = {};

  // 提取 __NEXT_DATA__
  const nextDataMatch = html.match(/id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nextDataMatch?.[1]) {
    try {
      const jsonStr = nextDataMatch[1].trim();
      result.nextData = JSON.parse(jsonStr);
    } catch {
      // JSON 解析失败
    }
  }

  return result;
}

async function xinpianchangParse(shareUrl) {
  let res;
  try {
    res = await fetch(shareUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/84.0.4147.125 Safari/537.3",
        "Upgrade-Insecure-Requests": "1",
        Referer: "https://www.xinpianchang.com/",
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError";
    return {
      code: isTimeout ? 504 : 502,
      msg: isTimeout ? "新片场请求超时，请稍后重试" : "新片场网络请求失败，请稍后重试",
    };
  }
  const html = await res.text();

  const extracted = extractFromHtml(html);

  if (!extracted.nextData) {
    // 2026-10-19 / 2026-12-20 线上实证：新片场 WAF 挑战页可能返回 HTTP 403 +
    // 「Embed Iframe」，也可能返回 HTTP 200 + x-tt-system-error / _waf_captcha_token
    // 验证码页，纯服务端请求无法执行 JS 通过挑战。统一归为反爬拦截。
    if (
      res.status === 403 ||
      res.headers.get("x-tt-system-error") ||
      html.includes("Embed Iframe") ||
      html.includes("_waf_captcha_token")
    ) {
      return { code: 400, msg: "新片场反爬拦截，暂时无法解析该链接" };
    }
    return { code: 400, msg: "新片场页面无 __NEXT_DATA__" };
  }

  const data = extracted.nextData?.props?.pageProps?.detail;
  const videoUrl = data?.video?.content?.progressive?.[0]?.url;

  if (!videoUrl) {
    return { code: 404, msg: "未找到新片场视频地址" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: data.title || "",
      author: data.author?.userinfo?.username || "",
      avatar: data.author?.userinfo?.avatar || "",
      cover: data.cover || "",
      url: videoUrl,
    },
  };
}

export default xinpianchangParse;
