/**
 * 平台专用路由（/api/douyin 等）的域名白名单：route 名 → 域名后缀 + 中文名。
 *
 * 这些路由对外一律关闭（解析统一走 /api/parse）。两处要用到这份名单：
 * - src/middleware.ts：路由解析前直接短路，不进 Next 的路由处理（本模块必须保持
 *   零依赖——middleware 不能引入 api-middleware 那套 analytics / wx-auth 依赖）；
 * - lib/api-middleware.ts：纵深防御 + 域名白名单校验（若未来放开某平台路由）。
 *
 * 与 lib/platforms.ts 的 PLATFORM_INFO.domains/shortDomains 对齐（route 名与平台 key
 * 命名不完全一致，如 /api/xhs→小红书、/api/ppxia→皮皮虾，故在此集中维护一份按
 * route 名的映射）。匹配规则：hostname === d || hostname.endsWith("." + d)，短链域名
 * （v.douyin.com 等）由主域名 douyin.com 的 endsWith 覆盖，无需重复列出。
 */
export const BLOCKED_PLATFORM_ROUTES: Record<
  string,
  { name: string; hosts: string[] }
> = {
  douyin: { name: "抖音", hosts: ["douyin.com", "iesdouyin.com", "snssdk.com", "wtturl.cn"] },
  bilibili: { name: "哔哩哔哩", hosts: ["bilibili.com", "b23.tv"] },
  xhs: {
    name: "小红书",
    hosts: ["xiaohongshu.com", "xhslink.com", "xhslink.cn", "rednote.com"],
  },
  kuaishou: { name: "快手", hosts: ["kuaishou.com", "kuaishoup.com"] },
  weibo: { name: "微博", hosts: ["weibo.com"] },
  lvzhou: { name: "绿洲", hosts: ["weibo.cn"] },
  ppxia: { name: "皮皮虾", hosts: ["pipix.com"] },
  pipigx: { name: "皮皮搞笑", hosts: ["pipigx.com"] },
  huoshan: { name: "火山", hosts: ["huoshan.com"] },
  weishi: { name: "微视", hosts: ["weishi.qq.com"] },
  xigua: { name: "西瓜视频", hosts: ["ixigua.com"] },
  zuiyou: { name: "最右", hosts: ["izuiyou.com", "xiaochuankeji.com", "xiaochuankeji.cn"] },
  quanmin: { name: "度小视", hosts: ["quanmin.baidu.com", "xspshare.baidu.com"] },
  lishipin: { name: "梨视频", hosts: ["pearvideo.com"] },
  huya: { name: "虎牙", hosts: ["huya.com"] },
  acfun: { name: "AcFun", hosts: ["acfun.cn"] },
  meipai: { name: "美拍", hosts: ["meipai.com"] },
  doupai: { name: "逗拍", hosts: ["doupai.cc"] },
  quanminkge: { name: "全民K歌", hosts: ["kg.qq.com", "quanmin.kg.qq.com"] },
  sixroom: { name: "六间房", hosts: ["6.cn"] },
  xinpianchang: { name: "新片场", hosts: ["xinpianchang.com"] },
  haokan: { name: "好看视频", hosts: ["haokan.baidu.com", "haokan.hao123.com"] },
  twitter: { name: "X (Twitter)", hosts: ["twitter.com", "x.com", "t.co"] },
  tiktok: { name: "TikTok", hosts: ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"] },
  qsmusic: { name: "汽水音乐", hosts: ["music.douyin.com", "qishui.douyin.com"] },
  dewu: { name: "得物", hosts: ["dewu.com", "poizon.com", "dw4.co"] },
  weixinmp: { name: "微信公众号", hosts: ["mp.weixin.qq.com"] },
  zhihu: { name: "知乎", hosts: ["zhihu.com"] },
  toutiao: { name: "今日头条", hosts: ["toutiao.com"] },
  lofter: { name: "网易LOFTER", hosts: ["lofter.com"] },
  cctv: { name: "央视", hosts: ["tv.cctv.com", "tv.cctv.cn"] },
  finder: { name: "微信视频号", hosts: ["weixin.qq.com", "channels.weixin.qq.com"] },
  yangshipin: { name: "央视频", hosts: ["yangshipin.cn", "yspapp.cn"] },
  qqmusic: { name: "QQ音乐", hosts: ["y.qq.com"] },
  netease: { name: "网易云音乐", hosts: ["music.163.com", "163cn.tv"] },
  kugou: { name: "酷狗音乐", hosts: ["kugou.com"] },
  doubao: { name: "豆包", hosts: ["doubao.com", "doubaocdn.com"] },
  jimeng: { name: "即梦AI", hosts: ["jimeng.jianying.com"] },
  kling: { name: "可灵AI", hosts: ["klingai.com", "klingai-share.kuaishou.com"] },
  hailuo: { name: "海螺AI", hosts: ["hailuoai.com", "hailuoai.video"] },
  qianwen: { name: "通义千问", hosts: ["qianwen.com", "qianwen.my.cn"] },
  yuanbao: { name: "腾讯元宝", hosts: ["yuanbao.tencent.com", "yb.tencent.com"] },
  xinghui: { name: "星绘AI", hosts: ["butterflyai.cn"] },
  xiaoyunque: { name: "小云雀AI", hosts: ["xiaoyunque.jianying.com", "xyq.jianying.com"] },
  quarkai: { name: "夸克AI", hosts: ["quark.cn"] },
  xianyu: { name: "闲鱼", hosts: ["goofish.com", "tb.cn", "item.taobao.com"] },
  pinduoduo: { name: "拼多多", hosts: ["pinduoduo.com", "yangkeduo.com"] },
  soul: { name: "Soul", hosts: ["soulapp.cn", "soulsmile.cn"] },
  tencentchannel: { name: "腾讯频道", hosts: ["pd.qq.com"] },
  jianying: { name: "剪映", hosts: ["capcut.cn", "ulikecam.com"] },
  kwaiying: { name: "快影", hosts: ["kwaiying.com", "gifshow.com"] },
  peiyinxiu: { name: "配音秀", hosts: ["peiyinxiu.com"] },
  songguo: { name: "松果时刻", hosts: ["pineconemoment.com"] },
  fanqie: { name: "番茄/红果", hosts: ["novelquickapp.com", "changdunovel.com", "hongguoduanju.com", "hainanyuyue.com"] },
};
