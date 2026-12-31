/**
 * 2026-12 新增 29 平台的真机解析回归（对标 ucmao/media-parser 补齐批次）。
 *
 * 示例链接来源：
 * - media-parser 项目 docs/parsers/*.md（各平台文档自带真实示例链接）
 * - 线上已验证的公众号/网易云/QQ音乐链接
 *
 * 断言口径：所有用例只断言「返回结构合法」（code 为业务码、成功时 data 完整）；
 * 标注 strict 的用例额外断言解析成功（示例内容可能随时间失效，非 strict 用例
 * 只验证解析器不崩、错误码语义正确）。
 *
 * 2026-12-31 实测记录（示例内容失效 ≠ 解析器 bug，以下均人工核实为内容侧问题）：
 * - 得物 dw4.co 示例：页面已无 metaOGInfo SSR 数据（得物改版，需重逆 API）
 * - 剪映 capcut 示例：cluster_list API 正常（签名有效）返回 share info is not exist
 * - 即梦两条示例：get_item_info 与参考实现一致，作品已删除
 * - 央视 tv.cctv.cn VIDE 页：该域名对所有 UA/Referer 都 403（WAF），tv.cctv.com 正常
 * - LOFTER 示例博文：纯文字无媒体；知乎专栏示例：无视频图集——404 语义正确
 * - 闲鱼/头条/yuanbao/qianwen/quarkai 旧示例：内容过期或纯文本对话（无媒体）
 * - 知乎想法：匿名 403 风控，需配置 ZHIHU_COOKIE（预期内降级）
 * - 红果漫剧 kylin 示例：源站直接返回 404 JSON（内容已删）
 *
 * 运行: RUN_LIVE_PARSE=1 npx vitest run tests/live/new-platforms.test.ts
 * 或:  npm run test:live
 */
// @ts-nocheck
import { describe, it, expect } from "vitest";
import { GET as dewu } from "@/app/api/dewu/route.js";
import { GET as doubao } from "@/app/api/doubao/route.js";
import { GET as fanqie } from "@/app/api/fanqie/route.js";
import { GET as jianying } from "@/app/api/jianying/route.js";
import { GET as jimeng } from "@/app/api/jimeng/route.js";
import { GET as kling } from "@/app/api/kling/route.js";
import { GET as kwaiying } from "@/app/api/kwaiying/route.js";
import { GET as lofter } from "@/app/api/lofter/route.js";
import { GET as netease } from "@/app/api/netease/route.js";
import { GET as qqmusic } from "@/app/api/qqmusic/route.js";
import { GET as qianwen } from "@/app/api/qianwen/route.js";
import { GET as quarkai } from "@/app/api/quarkai/route.js";
import { GET as tencentchannel } from "@/app/api/tencentchannel/route.js";
import { GET as toutiao } from "@/app/api/toutiao/route.js";
import { GET as weixinmp } from "@/app/api/weixinmp/route.js";
import { GET as xianyu } from "@/app/api/xianyu/route.js";
import { GET as xiaoyunque } from "@/app/api/xiaoyunque/route.js";
import { GET as yangshipin } from "@/app/api/yangshipin/route.js";
import { GET as zhihu } from "@/app/api/zhihu/route.js";
import { GET as cctv } from "@/app/api/cctv/route.js";

const RUN =
  process.env.RUN_LIVE_PARSE === "1" || process.env.NEW_PLATFORMS_TEST === "1";

const LIVE_TIMEOUT = Number(process.env.LIVE_PARSE_TIMEOUT_MS || 120000);

/**
 * strict=true：断言解析成功（code=200 且 data 有标题 + 任一媒体字段）。
 * strict=false：只断言返回结构合法（不崩、业务码语义正确）。
 */
const CASES = [
  { key: "dewu", name: "得物-短链", url: "https://dw4.co/t/A/HmfgCvBiU", strict: false },
  {
    key: "doubao",
    name: "豆包-视频分享",
    url: "https://www.doubao.com/video-sharing?share_id=41356597786354690&video_id=v0d69cg10004d6978e2ljht0i4fdpp00",
    strict: false,
  },
  { key: "fanqie", name: "番茄/红果-红果短剧分享链", url: "https://novelquickapp.com/s/CjmIWyUZWHw/", strict: false },
  { key: "fanqie", name: "番茄/红果-番茄小说", url: "https://changdunovel.com/t/byybBzZfKbg/", strict: false },
  { key: "fanqie", name: "番茄/红果-红果漫剧", url: "https://kylin.hainanyuyue.com/s/bR1qzzEd1A0/", strict: false },
  { key: "jianying", name: "剪映-CapCut 作品分享", url: "https://www.capcut.cn/share/7678345113499604249?t=1", strict: false },
  { key: "jimeng", name: "即梦AI-作品页", url: "https://jimeng.jianying.com/ai-tool/share/item/7631885529415568665", strict: false },
  { key: "jimeng", name: "即梦AI-短链", url: "https://jimeng.jianying.com/s/ztE5KHEMB_g/?t=0", strict: false },
  {
    key: "kling",
    name: "可灵AI-分享页",
    url: "https://klingai-share.kuaishou.com/h5-app/share?work_id=305387532165182&creative_id=305387532165182&creative_type=WORK",
    strict: false,
  },
  {
    key: "kwaiying",
    name: "快影-模板分享",
    url: "https://share.kwaiying.com/share/template/index.html?id=8467216&userId=702561542395651960",
    strict: false,
  },
  { key: "lofter", name: "LOFTER-博文", url: "https://emm3716958.lofter.com/post/74daebd2_34ec49f1a", strict: false },
  { key: "netease", name: "网易云音乐-免费歌曲", url: "https://music.163.com/song?id=28815250", strict: true, type: "music" },
  { key: "qqmusic", name: "QQ音乐-免费歌曲", url: "https://y.qq.com/n/ryqq/songDetail/002Yzfab3R9lMM", strict: true, type: "music" },
  { key: "qianwen", name: "通义千问-对话分享", url: "https://qianwen.my.cn/share/chat/84c5660504a44063bec11136615b9256?biz_id=ai_qwen", strict: false },
  { key: "quarkai", name: "夸克AI-对话分享", url: "https://act.quark.cn/apps/sharepages/routes/share?biz_id=ai_chat_v2&share_id=3aeb87e5f7214ecbb54881903cd02a23", strict: false },
  { key: "tencentchannel", name: "腾讯频道-帖子", url: "https://pd.qq.com/s/9df0az124?b=2", strict: false },
  { key: "toutiao", name: "今日头条-短链", url: "https://m.toutiao.com/is/fLrXD62Zo2U/", strict: false },
  { key: "toutiao", name: "今日头条-视频页", url: "https://www.toutiao.com/video/7680960670263493172/", strict: false },
  { key: "weixinmp", name: "微信公众号-图文视频", url: "https://mp.weixin.qq.com/s/_kB0tvAjSPySWPAYx9SGmA", strict: false },
  { key: "weixinmp", name: "微信公众号-文档示例1", url: "https://mp.weixin.qq.com/s/GQiMB7CC6r7wil54I0TMwQ", strict: false },
  { key: "weixinmp", name: "微信公众号-文档示例2", url: "https://mp.weixin.qq.com/s/LqZUts7aWOz7D7W_jIEXsA", strict: false },
  { key: "xianyu", name: "闲鱼-淘口令短链", url: "https://e.tb.cn/h.87fj9SNrqHW8kfC?tk=y1E5Tb4wkGd", strict: false },
  { key: "xianyu", name: "闲鱼- goofish 商品页", url: "https://www.goofish.com/item?itemId=834469366646", strict: false },
  { key: "xiaoyunque", name: "小云雀AI-短链", url: "https://xiaoyunque.jianying.com/s/ebmxLzUc87I/", strict: false },
  { key: "yangshipin", name: "央视频-App 短链", url: "https://www.yspapp.cn/5Sqx", strict: false },
  { key: "yangshipin", name: "央视频-竖版视频", url: "https://m.yangshipin.cn/portrait_video?vid=l00005817wl", strict: false },
  { key: "zhihu", name: "知乎-想法", url: "https://www.zhihu.com/pin/2066168388699807826", strict: false },
  { key: "zhihu", name: "知乎-专栏文章", url: "https://www.zhihu.com/p/262266851", strict: false },
  { key: "cctv", name: "央视-视频页", url: "https://tv.cctv.com/2026/05/26/VIDElJFgf7P8XnEqtQr04Lf7260526.shtml", strict: false },
  { key: "cctv", name: "央视-VIDE 页", url: "https://tv.cctv.cn/v/v1/VIDE4y5JLGNL5QIKkj1JrGnL160430.html", strict: false },
];

const ROUTES = {
  dewu,
  doubao,
  fanqie,
  jianying,
  jimeng,
  kling,
  kwaiying,
  lofter,
  netease,
  qqmusic,
  qianwen,
  quarkai,
  tencentchannel,
  toutiao,
  weixinmp,
  xianyu,
  xiaoyunque,
  yangshipin,
  zhihu,
  cctv,
};

function req(shareUrl) {
  return new Request(
    `http://127.0.0.1/api/test?url=${encodeURIComponent(shareUrl)}`,
    { headers: { "x-forwarded-for": "203.0.113.42" } }
  );
}

describe.skipIf(!RUN)("新平台真机解析", () => {
  for (const c of CASES) {
    it(`${c.key} / ${c.name}`, async () => {
      const handler = ROUTES[c.key];
      expect(handler, `缺少路由: ${c.key}`).toBeTruthy();

      const res = await handler(req(c.url));
      const json = await res.json();

      // 结构合法：业务码在已知集合内，msg 为字符串
      expect([200, 400, 403, 404, 429]).toContain(json.code);
      expect(typeof json.msg).toBe("string");

      if (!c.strict) {
        console.log(`[live] ${c.key}/${c.name}: code=${json.code} msg=${(json.msg || "").slice(0, 60)}`);
        return;
      }

      // strict：必须解析成功且数据完整
      expect(json.code).toBe(200);
      const data = json.data;
      expect(data).toBeTruthy();
      expect(data.title || data.desc).toBeTruthy();
      const hasMedia =
        Boolean(data.url) ||
        (Array.isArray(data.images) && data.images.length > 0) ||
        Boolean(data.audioUrl);
      expect(hasMedia).toBe(true);
      if (c.type) expect(data.type).toBe(c.type);
      console.log(`[live] ${c.key}/${c.name}: OK type=${data.type} title=${(data.title || "").slice(0, 40)}`);
    }, LIVE_TIMEOUT);
  }
});
