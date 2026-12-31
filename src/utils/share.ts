import type { VideoPlatformKey } from "@/config/video-platforms";

export type Platform = VideoPlatformKey;

/**
 * 归一化抖音短链：v.douyin.com/<code> 之后只保留这一段。
 * 分享文案里紧跟短链的口令数字码（「https://v.douyin.com/xxxx/ 7.66 …」）在部分复制
 * 路径下没有空格分隔，下面的正则会连着取成 v.douyin.com/xxxx/7.66；短链后面跟任何
 * 路径都不是合法短链（2026-12-22 线上同一位用户连试 5 次全部「无法解析视频 ID」）。
 * 服务端抖音解析器入口同样调用它兜底。非短链原样返回。
 */
export function normalizeDouyinShortLink(url: string): string {
  return url.replace(
    /^(https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+)\/.*$/i,
    "$1/"
  );
}

// 提取文本中的第一个 URL（包含常见分享文案里的 URL）
export function extractUrl(text: string): string | null {
  const httpUrl = text.match(
    /(https?:\/\/[^\s\u3000\u00A0，。！？、；：【】（）《》“”‘’]+)/
  );
  if (httpUrl && httpUrl[1]) {
    return normalizeDouyinShortLink(
      httpUrl[1].replace(/[，。！？、；：.,!?;]+$/, "")
    );
  }

  const bareUrlMatch = text.match(
    /(?:^|\s)((?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}\/[^\s\u3000\u00A0，。！？、；：【】（）《》“”‘’]+)/
  );
  if (bareUrlMatch && bareUrlMatch[1]) {
    return normalizeDouyinShortLink(
      bareUrlMatch[1].replace(/[，。！？、；：.,!?;]+$/, "")
    );
  }

  return null;
}

/** 是否包含任一受支持平台的 URL 片段（用于剪贴板自动读取等） */
export function hasValidVideoUrl(text: string): boolean {
  const supported = [
    "douyin.com",
    "iesdouyin.com",
    "v.douyin.com",
    "snssdk.com",
    "kuaishou.com",
    "v.kuaishou.com",
    "weibo.com",
    "weibo.cn",
    "video.weibo.com",
    "oasis.weibo.cn",
    "xiaohongshu.com",
    "xhslink.com",
    "xhslink.cn",
    "rednote.com",
    "bilibili.com",
    "b23.tv",
    "music.douyin.com",
    "qishui.douyin.com",
    "h5.pipigx.com",
    "h5.pipix.com",
    "share.huoshan.com",
    "huoshan.com",
    "weishi.qq.com",
    "ixigua.com",
    "xiaochuankeji.cn",
    "xspshare.baidu.com",
    "pearvideo.com",
    "huya.com",
    "acfun.cn",
    "meipai.com",
    "doupai.cc",
    "kg.qq.com",
    "xinpianchang.com",
    "haokan.baidu.com",
    "haokan.hao123.com",
    "twitter.com",
    "x.com",
    "t.co",
    "6.cn",
    "tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com",
    "dewu.com",
    "dw4.co",
    "poizon.com",
    "mp.weixin.qq.com",
    "zhihu.com",
    "weixin.qq.com",
    "channels.weixin.qq.com",
    "yangshipin.cn",
    "yspapp.cn",
    "y.qq.com",
    "music.163.com",
    "163cn.tv",
    "kugou.com",
    "doubao.com",
    "aka.doubaocdn.com",
    "jimeng.jianying.com",
    "klingai.com",
    "hailuoai.com",
    "hailuoai.video",
    "qianwen.com",
    "qianwen.my.cn",
    "yb.tencent.com",
    "yuanbao.tencent.com",
    "butterflyai.cn",
    "xiaoyunque.jianying.com",
    "xyq.jianying.com",
    "quark.cn",
    "goofish.com",
    "e.tb.cn",
    "pinduoduo.com",
    "yangkeduo.com",
    "soulapp.cn",
    "soulsmile.cn",
    "pd.qq.com",
    "capcut.cn",
    "ulikecam.com",
    "kwaiying.com",
    "peiyinxiu.com",
    "pineconemoment.com",
    "novelquickapp.com",
    "changdunovel.com",
    "hongguoduanju.com",
    "toutiao.com",
    "m.toutiao.com",
    "lofter.com",
    "tv.cctv.com",
    "tv.cctv.cn",
  ];
  const t = text.toLowerCase();
  return supported.some((d) => t.includes(d));
}

/**
 * 根据文本粗略检测平台（先匹配更具体的域名）
 * 识别不到时返回 null（不再兜底返回 douyin——任意 URL 都被当抖音解析会误导用户）
 */
export function detectPlatform(text: string): VideoPlatformKey | null {
  const firstUrl = extractUrl(text) || "";
  const lower = firstUrl.toLowerCase();

  if (
    lower.includes("music.douyin.com") ||
    lower.includes("qishui.douyin.com")
  )
    return "qsmusic";
  if (
    lower.includes("t.co/") ||
    lower.includes("twitter.com/") ||
    lower.includes("x.com/")
  ) {
    return "twitter";
  }
  if (lower.includes("b23.tv") || lower.includes("bilibili.com"))
    return "bilibili";
  if (lower.includes("v.huya.com") || lower.includes("huya.com")) return "huya";
  if (lower.includes("acfun.cn")) return "acfun";
  if (lower.includes("pearvideo.com")) return "lishipin";
  if (lower.includes("ixigua.com")) return "xigua";
  if (lower.includes("huoshan.com") || lower.includes("share.huoshan.com"))
    return "huoshan";
  if (lower.includes("weishi.qq.com")) return "weishi";
  if (lower.includes("xiaochuankeji.cn")) return "zuiyou";
  if (lower.includes("xspshare.baidu.com")) return "quanmin";
  if (
    lower.includes("haokan.baidu.com") ||
    lower.includes("haokan.hao123.com")
  ) {
    return "haokan";
  }
  if (lower.includes("meipai.com")) return "meipai";
  if (lower.includes("doupai.cc")) return "doupai";
  if (lower.includes("kg.qq.com")) return "quanminkge";
  if (lower.includes("xinpianchang.com")) return "xinpianchang";
  if (lower.includes("oasis.weibo.cn")) return "lvzhou";

  try {
    const href = firstUrl.startsWith("http")
      ? firstUrl
      : `https://${firstUrl}`;
    const host = new URL(href).hostname.toLowerCase();
    if (host === "weibo.cn") return "lvzhou";
    if (host === "6.cn" || host.endsWith(".6.cn")) return "sixroom";
  } catch {
    /* ignore */
  }

  if (
    lower.includes("xhslink.com") ||
    lower.includes("xhslink.cn") ||
    lower.includes("xiaohongshu.com") ||
    lower.includes("rednote.com")
  )
    return "xhs";
  if (lower.includes("video.weibo.com")) return "weibo";
  if (lower.includes("weibo.com")) return "weibo";
  if (lower.includes("v.kuaishou.com") || lower.includes("kuaishou.com"))
    return "kuaishou";
  if (lower.includes("h5.pipigx.com")) return "pipigx";
  if (lower.includes("h5.pipix.com")) return "ppxia";
  if (
    lower.includes("tiktok.com") ||
    lower.includes("vm.tiktok.com") ||
    lower.includes("vt.tiktok.com")
  )
    return "tiktok";
  if (lower.includes("snssdk.com") || lower.includes("douyin.com"))
    return "douyin";
  if (
    lower.includes("dewu.com") ||
    lower.includes("dw4.co") ||
    lower.includes("poizon.com")
  )
    return "dewu";
  if (lower.includes("mp.weixin.qq.com")) return "weixinmp";
  // 视频号/拼多多为 Cookie 依赖平台（lib/cookieRequiredPlatforms.ts），默认隐藏：
  // 识别到也不返回平台 key，让用户走「无法识别」的通用文案而非具体平台失败
  if (
    lower.includes("weixin.qq.com/sph/") ||
    lower.includes("channels.weixin.qq.com")
  )
    return null;
  if (lower.includes("yangshipin.cn") || lower.includes("yspapp.cn"))
    return "yangshipin";
  if (lower.includes("y.qq.com")) return "qqmusic";
  if (lower.includes("music.163.com") || lower.includes("163cn.tv") || lower.includes("fn.music.163.com"))
    return "netease";
  if (lower.includes("kugou.com")) return "kugou";
  if (
    lower.includes("doubao.com") ||
    lower.includes("doubaocdn.com")
  )
    return "doubao";
  if (lower.includes("jimeng.jianying.com")) return "jimeng";
  if (lower.includes("klingai.com") || lower.includes("klingai-share.kuaishou.com"))
    return "kling";
  if (lower.includes("hailuoai.com") || lower.includes("hailuoai.video"))
    return "hailuo";
  if (lower.includes("qianwen.com") || lower.includes("qianwen.my.cn"))
    return "qianwen";
  if (lower.includes("yuanbao.tencent.com") || lower.includes("yb.tencent.com"))
    return "yuanbao";
  if (lower.includes("butterflyai.cn")) return "xinghui";
  if (lower.includes("xiaoyunque.jianying.com") || lower.includes("xyq.jianying.com"))
    return "xiaoyunque";
  if (lower.includes("quark.cn")) return "quarkai";
  if (lower.includes("goofish.com") || lower.includes("e.tb.cn") || lower.includes("m.tb.cn") || lower.includes("item.taobao.com"))
    return "xianyu";
  // 拼多多为 Cookie 依赖平台（lib/cookieRequiredPlatforms.ts），默认隐藏
  if (lower.includes("pinduoduo.com") || lower.includes("yangkeduo.com"))
    return null;
  if (lower.includes("soulapp.cn") || lower.includes("soulsmile.cn"))
    return "soul";
  if (lower.includes("pd.qq.com")) return "tencentchannel";
  if (lower.includes("capcut.cn") || lower.includes("ulikecam.com"))
    return "jianying";
  if (lower.includes("kwaiying.com") || lower.includes("share.kwaiying.com"))
    return "kwaiying";
  if (lower.includes("peiyinxiu.com")) return "peiyinxiu";
  if (lower.includes("pineconemoment.com")) return "songguo";
  if (
    lower.includes("novelquickapp.com") ||
    lower.includes("changdunovel.com") ||
    lower.includes("hongguoduanju.com") ||
    lower.includes("hainanyuyue.com")
  )
    return "fanqie";
  if (lower.includes("zhuanlan.zhihu.com") || lower.includes("zhihu.com"))
    return "zhihu";
  if (
    lower.includes("m.toutiao.com") ||
    lower.includes("adshare.toutiao.com") ||
    lower.includes("toutiao.com")
  )
    return "toutiao";
  if (lower.includes("lofter.com")) return "lofter";
  if (
    lower.includes("tv.cctv.com") ||
    lower.includes("tv.cctv.cn")
  )
    return "cctv";

  return null;
}

export function extractUrlFromText(text: string): string | null {
  const httpUrl = text.match(
    /(https?:\/\/[^\s\u3000\u00A0，。！？、；：【】（）《》"'"'"'"]+)/
  );
  if (httpUrl && httpUrl[1]) {
    return normalizeDouyinShortLink(
      httpUrl[1].replace(/[，。！？、；：.,!?;]+$/, "")
    );
  }

  const bareUrlMatch = text.match(
    /(?:^|\s)((?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}\/[^\s\u3000\u00A0，。！？、；：【】（）《》"'"'"'"]+)/
  );
  if (bareUrlMatch && bareUrlMatch[1]) {
    return normalizeDouyinShortLink(
      bareUrlMatch[1].replace(/[，。！？、；：.,!?;]+$/, "")
    );
  }

  return null;
}
