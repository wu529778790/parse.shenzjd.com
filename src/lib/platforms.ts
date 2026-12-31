/**
 * 统一平台配置
 * 参考: https://github.com/wujunwei928/parse-video
 */

// 平台常量
export const PLATFORMS = {
  DOUYIN: "douyin",
  KUAISHOU: "kuaishou",
  XHS: "redbook",
  PIPIXIA: "pipixia",
  HUOSHAN: "huoshan",
  WEISHI: "weishi",
  XIGUA: "xigua",
  ZUIYOU: "zuiyou",
  LISHI_PIN: "lishipin",
  PIPI_GX: "pipigx",
  HUYA: "huya",
  BILIBILI: "bilibili",
  WEIBO: "weibo",
  LVZHOU: "lvzhou",
  MEIPAI: "meipai",
  DOUPAI: "doupai",
  QUANMIN_KGE: "quanminkge",
  SIXROOM: "sixroom",
  XINPIANCHANG: "xinpianchang",
  HAOKAN: "haokan",
  ACFUN: "acfun",
  TWITTER: "twitter",
  QUANMIN: "quanmin", // 度小视
  TIKTOK: "tiktok",
  QSMUSIC: "qsmusic", // 汽水音乐
  DEWU: "dewu", // 得物
  WEIXINMP: "weixinmp", // 微信公众号
  ZHIHU: "zhihu", // 知乎
  TOUTIAO: "toutiao", // 今日头条
  LOFTER: "lofter", // 网易 LOFTER
  CCTV: "cctv", // 央视
  FINDER: "finder", // 微信视频号
  YANGSHIPIN: "yangshipin", // 央视频
  QQMUSIC: "qqmusic", // QQ 音乐
  NETEASE: "netease", // 网易云音乐
  KUGOU: "kugou", // 酷狗音乐
  DOUBAO: "doubao", // 豆包
  JIMENG: "jimeng", // 即梦AI
  KLING: "kling", // 可灵AI
  HAILUO: "hailuo", // 海螺AI
  QIANWEN: "qianwen", // 通义千问
  YUANBAO: "yuanbao", // 腾讯元宝
  XINGHUI: "xinghui", // 星绘AI
  XIAOYUNQUE: "xiaoyunque", // 小云雀AI
  QUARKAI: "quarkai", // 夸克AI
  XIANYU: "xianyu", // 闲鱼
  PINDUODUO: "pinduoduo", // 拼多多
  SOUL: "soul", // Soul
  TENCENTCHANNEL: "tencentchannel", // 腾讯频道
  JIANYING: "jianying", // 剪映/CapCut
  KWAIYING: "kwaiying", // 快影
  PEIYINXIU: "peiyinxiu", // 配音秀
  SONGGUO: "songguo", // 松果时刻
  FANQIE: "fanqie", // 番茄小说/红果短剧
} as const;

type PlatformKey = (typeof PLATFORMS)[keyof typeof PLATFORMS];

export interface PlatformInfoEntry {
  name: string;
  nameEn: string;
  domains: string[];
  shortDomains: string[];
  supportsIdParse: boolean;
}

// 平台信息映射
export const PLATFORM_INFO: Record<PlatformKey, PlatformInfoEntry> = {
  [PLATFORMS.DOUYIN]: {
    name: "抖音",
    nameEn: "Douyin",
    domains: ["douyin.com", "iesdouyin.com"],
    shortDomains: ["v.douyin.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.KUAISHOU]: {
    name: "快手",
    nameEn: "Kuaishou",
    domains: ["kuaishou.com", "kuaishoup.com"],
    shortDomains: ["v.kuaishou.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.XHS]: {
    name: "小红书",
    nameEn: "Xiaohongshu",
    // rednote.com 是小红书海外站：海外出口访问笔记页会被 302 过去，用户也可能直接贴它的链接
    domains: ["xiaohongshu.com", "xhslink.com", "xhslink.cn", "rednote.com"],
    shortDomains: ["xhslink.com", "xhslink.cn"],
    supportsIdParse: false,
  },
  [PLATFORMS.PIPIXIA]: {
    name: "皮皮虾",
    nameEn: "Pipixia",
    domains: ["pipix.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.HUOSHAN]: {
    name: "火山小视频",
    nameEn: "Huoshan",
    domains: ["huoshan.com"],
    shortDomains: ["share.huoshan.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.WEISHI]: {
    name: "微视",
    nameEn: "Weishi",
    domains: ["weishi.qq.com"],
    shortDomains: ["isee.weishi.qq.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.XIGUA]: {
    name: "西瓜视频",
    nameEn: "Xigua",
    domains: ["ixigua.com"],
    shortDomains: ["v.ixigua.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.ZUIYOU]: {
    name: "最右",
    nameEn: "Zuiyou",
    domains: ["izuiyou.com", "xiaochuankeji.com"],
    shortDomains: ["share.xiaochuankeji.cn"],
    supportsIdParse: false,
  },
  [PLATFORMS.LISHI_PIN]: {
    name: "梨视频",
    nameEn: "Lishipin",
    domains: ["pearvideo.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.PIPI_GX]: {
    name: "皮皮搞笑",
    nameEn: "Pipigaoxiao",
    domains: ["pipigx.com"],
    shortDomains: ["h5.pipigx.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.HUYA]: {
    name: "虎牙直播",
    nameEn: "Huya",
    domains: ["huya.com"],
    shortDomains: ["v.huya.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.BILIBILI]: {
    name: "哔哩哔哩",
    nameEn: "Bilibili",
    domains: ["bilibili.com", "b23.tv"],
    shortDomains: ["b23.tv"],
    supportsIdParse: false,
  },
  [PLATFORMS.WEIBO]: {
    name: "微博",
    nameEn: "Weibo",
    domains: ["weibo.com", "m.weibo.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.LVZHOU]: {
    name: "绿洲",
    nameEn: "Lvzhou",
    domains: ["weibo.cn"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.MEIPAI]: {
    name: "美拍",
    nameEn: "Meipai",
    domains: ["meipai.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.DOUPAI]: {
    name: "逗拍",
    nameEn: "Doupai",
    domains: ["doupai.cc"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.QUANMIN_KGE]: {
    name: "全民K歌",
    nameEn: "Quanminkge",
    domains: ["kg.qq.com", "quanmin.kg.qq.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.SIXROOM]: {
    name: "六间房",
    nameEn: "Sixroom",
    domains: ["6.cn"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.XINPIANCHANG]: {
    name: "新片场",
    nameEn: "Xinpianchang",
    domains: ["xinpianchang.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.HAOKAN]: {
    name: "好看视频",
    nameEn: "Haokan",
    domains: ["haokan.baidu.com", "haokan.hao123.com"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.ACFUN]: {
    name: "AcFun",
    nameEn: "Acfun",
    domains: ["acfun.cn"],
    shortDomains: [],
    supportsIdParse: true,
  },
  [PLATFORMS.TWITTER]: {
    name: "Twitter/X",
    nameEn: "Twitter",
    domains: ["twitter.com", "x.com", "t.co"],
    shortDomains: ["t.co"],
    supportsIdParse: true,
  },
  [PLATFORMS.QUANMIN]: {
    name: "度小视",
    nameEn: "Quanmin",
    domains: ["quanmin.baidu.com", "xspshare.baidu.com"],
    shortDomains: ["xspshare.baidu.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.TIKTOK]: {
    name: "TikTok",
    nameEn: "Tiktok",
    domains: ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
    shortDomains: ["vm.tiktok.com", "vt.tiktok.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.QSMUSIC]: {
    name: "汽水音乐",
    nameEn: "Qishui Music",
    domains: ["music.douyin.com", "qishui.douyin.com"],
    shortDomains: ["qishui.douyin.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.DEWU]: {
    name: "得物",
    nameEn: "Dewu",
    domains: ["dewu.com", "poizon.com", "dw4.co"],
    shortDomains: ["dw4.co"],
    supportsIdParse: false,
  },
  [PLATFORMS.WEIXINMP]: {
    name: "微信公众号",
    nameEn: "WeChat MP",
    domains: ["mp.weixin.qq.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.ZHIHU]: {
    name: "知乎",
    nameEn: "Zhihu",
    domains: ["zhihu.com", "zhuanlan.zhihu.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.TOUTIAO]: {
    name: "今日头条",
    nameEn: "Toutiao",
    domains: ["toutiao.com", "toutiaoimg.com"],
    shortDomains: ["m.toutiao.com", "adshare.toutiao.com"],
    supportsIdParse: true,
  },
  [PLATFORMS.LOFTER]: {
    name: "网易LOFTER",
    nameEn: "LOFTER",
    domains: ["lofter.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.CCTV]: {
    name: "央视",
    nameEn: "CCTV",
    domains: ["tv.cctv.com", "tv.cctv.cn"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.FINDER]: {
    name: "微信视频号",
    nameEn: "WeChat Channels",
    domains: ["weixin.qq.com", "channels.weixin.qq.com"],
    shortDomains: ["weixin.qq.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.YANGSHIPIN]: {
    name: "央视频",
    nameEn: "Yangshipin",
    domains: ["yangshipin.cn", "yspapp.cn"],
    shortDomains: ["yspapp.cn"],
    supportsIdParse: false,
  },
  [PLATFORMS.QQMUSIC]: {
    name: "QQ音乐",
    nameEn: "QQ Music",
    domains: ["y.qq.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.NETEASE]: {
    name: "网易云音乐",
    nameEn: "NetEase Music",
    domains: ["music.163.com", "163cn.tv"],
    shortDomains: ["163cn.tv"],
    supportsIdParse: false,
  },
  [PLATFORMS.KUGOU]: {
    name: "酷狗音乐",
    nameEn: "Kugou Music",
    domains: ["kugou.com"],
    shortDomains: ["t1.kugou.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.DOUBAO]: {
    name: "豆包",
    nameEn: "Doubao",
    domains: ["doubao.com", "doubaocdn.com"],
    shortDomains: ["aka.doubaocdn.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.JIMENG]: {
    name: "即梦AI",
    nameEn: "Jimeng",
    domains: ["jimeng.jianying.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.KLING]: {
    name: "可灵AI",
    nameEn: "Kling",
    domains: ["klingai.com", "klingai-share.kuaishou.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.HAILUO]: {
    name: "海螺AI",
    nameEn: "Hailuo",
    domains: ["hailuoai.com", "hailuoai.video"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.QIANWEN]: {
    name: "通义千问",
    nameEn: "Qianwen",
    domains: ["qianwen.com", "qianwen.my.cn"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.YUANBAO]: {
    name: "腾讯元宝",
    nameEn: "Yuanbao",
    domains: ["yuanbao.tencent.com", "yb.tencent.com"],
    shortDomains: ["yb.tencent.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.XINGHUI]: {
    name: "星绘AI",
    nameEn: "Xinghui",
    domains: ["butterflyai.cn"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.XIAOYUNQUE]: {
    name: "小云雀AI",
    nameEn: "Xiaoyunque",
    domains: ["xiaoyunque.jianying.com", "xyq.jianying.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.QUARKAI]: {
    name: "夸克AI",
    nameEn: "Quark AI",
    domains: ["quark.cn"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.XIANYU]: {
    name: "闲鱼",
    nameEn: "Xianyu",
    domains: ["goofish.com", "tb.cn", "item.taobao.com"],
    shortDomains: ["e.tb.cn", "m.tb.cn"],
    supportsIdParse: false,
  },
  [PLATFORMS.PINDUODUO]: {
    name: "拼多多",
    nameEn: "Pinduoduo",
    domains: ["pinduoduo.com", "yangkeduo.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.SOUL]: {
    name: "Soul",
    nameEn: "Soul",
    domains: ["soulapp.cn", "soulsmile.cn"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.TENCENTCHANNEL]: {
    name: "腾讯频道",
    nameEn: "Tencent Channel",
    domains: ["pd.qq.com"],
    shortDomains: ["pd.qq.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.JIANYING]: {
    name: "剪映",
    nameEn: "Jianying",
    domains: ["capcut.cn", "ulikecam.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.KWAIYING]: {
    name: "快影",
    nameEn: "Kwaiying",
    domains: ["kwaiying.com", "gifshow.com"],
    shortDomains: ["share.kwaiying.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.PEIYINXIU]: {
    name: "配音秀",
    nameEn: "Peiyinxiu",
    domains: ["peiyinxiu.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
  [PLATFORMS.SONGGUO]: {
    name: "松果时刻",
    nameEn: "Pinecone Moment",
    domains: ["pineconemoment.com"],
    shortDomains: ["m.pineconemoment.com"],
    supportsIdParse: false,
  },
  [PLATFORMS.FANQIE]: {
    name: "番茄/红果",
    nameEn: "Fanqie",
    domains: ["novelquickapp.com", "changdunovel.com", "hongguoduanju.com", "hainanyuyue.com"],
    shortDomains: [],
    supportsIdParse: false,
  },
};

// 从 URL 识别平台
export function identifyPlatform(url: string): string | null {
  const hostname = new URL(url).hostname.toLowerCase();

  // 第一轮：短域名（更具体，优先匹配）
  for (const [platform, info] of Object.entries(PLATFORM_INFO)) {
    if (info.shortDomains?.some((d) => hostname === d || hostname.endsWith(`.${d}`))) {
      return platform;
    }
  }

  // 第二轮：主域名。同一 hostname 可能命中多个平台（如 qishui.douyin.com
  // 同时是汽水音乐与抖音的子域名），取匹配到的最长域名（最具体）优先。
  let best: { platform: string; domain: string } | null = null;
  for (const [platform, info] of Object.entries(PLATFORM_INFO)) {
    for (const d of info.domains) {
      if (hostname === d || hostname.endsWith(`.${d}`)) {
        if (!best || d.length > best.domain.length) {
          best = { platform, domain: d };
        }
      }
    }
  }

  return best ? best.platform : null;
}

// 获取平台信息
export function getPlatformInfo(platform: string): PlatformInfoEntry | null {
  return PLATFORM_INFO[platform as PlatformKey] || null;
}

// 获取平台名称
export function getPlatformName(platform: string): string {
  return PLATFORM_INFO[platform as PlatformKey]?.name || platform;
}

// 获取所有支持 ID 解析的平台
export function getPlatformsSupportingIdParse(): string[] {
  return Object.entries(PLATFORM_INFO)
    .filter(([, info]) => info.supportsIdParse)
    .map(([platform]) => platform);
}

// 平台域名列表（用于 URL 验证）
export const ALL_DOMAINS: string[] = [
  // 主域名
  "douyin.com",
  "iesdouyin.com",
  "kuaishou.com",
  "xiaohongshu.com",
  "pipix.com",
  "huoshan.com",
  "weishi.qq.com",
  "ixigua.com",
  "izuiyou.com",
  "xiaochuankeji.com",
  "pearvideo.com",
  "pipigx.com",
  "huya.com",
  "bilibili.com",
  "weibo.com",
  "m.weibo.com",
  "weibo.cn",
  "meipai.com",
  "doupai.cc",
  "kg.qq.com",
  "quanmin.kg.qq.com",
  "6.cn",
  "xinpianchang.com",
  "haokan.baidu.com",
  "haokan.hao123.com",
  "acfun.cn",
  "twitter.com",
  "x.com",
  "t.co",
  "quanmin.baidu.com",
  "xspshare.baidu.com",
  // 汽水音乐
  "music.douyin.com",
  "qishui.douyin.com",
  // 海外平台
  "tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  // 得物
  "dewu.com",
  "poizon.com",
  "dw4.co",
  // 微信公众号
  "mp.weixin.qq.com",
  // 知乎
  "zhihu.com",
  // 今日头条
  "toutiao.com",
  "m.toutiao.com",
  "adshare.toutiao.com",
  // 网易 LOFTER
  "lofter.com",
  // 央视
  "tv.cctv.com",
  "tv.cctv.cn",
  // 微信视频号
  "weixin.qq.com",
  "channels.weixin.qq.com",
  // 央视频
  "yangshipin.cn",
  "yspapp.cn",
  // 音乐平台
  "y.qq.com",
  "music.163.com",
  "163cn.tv",
  "kugou.com",
  "t1.kugou.com",
  // AI 生成内容平台
  "doubao.com",
  "doubaocdn.com",
  "aka.doubaocdn.com",
  "jimeng.jianying.com",
  "klingai.com",
  "klingai-share.kuaishou.com",
  "hailuoai.com",
  "hailuoai.video",
  "qianwen.com",
  "qianwen.my.cn",
  "yuanbao.tencent.com",
  "yb.tencent.com",
  "butterflyai.cn",
  "xiaoyunque.jianying.com",
  "xyq.jianying.com",
  "quark.cn",
  // 长尾平台
  "goofish.com",
  "e.tb.cn",
  "m.tb.cn",
  "item.taobao.com",
  "pinduoduo.com",
  "yangkeduo.com",
  "soulapp.cn",
  "soulsmile.cn",
  "pd.qq.com",
  "capcut.cn",
  "ulikecam.com",
  "kwaiying.com",
  "gifshow.com",
  "peiyinxiu.com",
  "pineconemoment.com",
  "novelquickapp.com",
  "changdunovel.com",
  "hongguoduanju.com",
  "hainanyuyue.com",
  // 短链接域名
  "v.douyin.com",
  "v.kuaishou.com",
  "xhslink.com",
  "xhslink.cn",
  "rednote.com",
  "v.ixigua.com",
  "share.xiaochuankeji.cn",
  "share.huoshan.com",
  "isee.weishi.qq.com",
  "h5.pipigx.com",
  "v.huya.com",
  "b23.tv",
];
