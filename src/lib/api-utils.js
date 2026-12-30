// API 工具函数：缓存、速率限制和日志

// 「内容已删除」统一文案：解析器对确定性的永久失败（原内容已删除/不可见）统一返回
// 此 msg，result-cache 据此把这类失败也写入共享缓存（瞬时反爬失败仍然不缓存）
export const DELETED_CONTENT_MSG = "该内容已被删除";

// 环境检测
const isDevelopment = process.env.NODE_ENV === 'development';

// 北京时间格式化（日志用）：YYYY-MM-DD HH:mm:ss
// 各路由的流水日志统一用北京时间，避免看日志时手动 +8 换算。
// formatter 提到模块级复用：本函数每个请求至少调一次，而 Intl.DateTimeFormat
// 的构造开销远大于 format() 本身。
const beijingFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function beijingNow() {
  return beijingFormatter.format(new Date()).replace(/\//g, "-");
}

// 条件日志工具
export const logger = {
  log: (...args) => {
    if (isDevelopment) {
      console.log(...args);
    }
  },
  warn: (...args) => {
    // warn 在生产环境也输出，便于线上问题排查
    console.warn(...args);
  },
  error: (...args) => {
    // 生产环境也记录错误
    console.error(...args);
  },
  info: (...args) => {
    if (isDevelopment) {
      console.info(...args);
    }
  }
};

// 缓存相关配置
const CACHE_DURATION = 5 * 60 * 1000; // 5分钟缓存
const CACHE_MAX_SIZE = 500;          // 最大缓存条目数
let cache = new Map();

// 惰性清理过期缓存
function evictExpiredCache() {
  const now = Date.now();
  let cleaned = 0;
  for (const [key, value] of cache.entries()) {
    if (now - value.timestamp > CACHE_DURATION) {
      cache.delete(key);
      cleaned++;
    }
  }
  if (cleaned > 0) {
    logger.log(`Cleaned up ${cleaned} expired cache entries, remaining: ${cache.size}`);
  }
}

export const getCachedResponse = (url) => {
  const cached = cache.get(url);
  if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
    logger.log('Cache hit for:', url.substring(0, 50) + '...');
    return cached.data;
  }
  // 过期条目立即删除
  if (cached) {
    cache.delete(url);
  }
  logger.log('Cache miss for:', url.substring(0, 50) + '...');
  return null;
};

export const setCacheResponse = (url, data) => {
  // 只缓存成功结果（code=200）：失败可能是瞬时反爬/网络抖动，缓存会放大错误，
  // 用户重试时命中缓存的错误结果永远无法重新解析成功。
  if (!data || data.code !== 200) {
    logger.log('Skip cache for non-success result:', url.substring(0, 50) + '...');
    return;
  }
  // 超过阈值时触发惰性清理
  if (cache.size >= CACHE_MAX_SIZE) {
    evictExpiredCache();
  }
  cache.set(url, {
    data,
    timestamp: Date.now()
  });
  logger.log('Cache set for:', url.substring(0, 50) + '...');
};

// 速率限制相关配置：路由处理函数内的兜底，与 middleware 的接口限频（API_RATE_LIMITS）
// 是相互独立的两层计数，这里保持较宽的 60 次/分钟。
export const rateLimit = (() => {
  const requests = new Map();
  const WINDOW_SIZE = 60000; // 1分钟
  const MAX_REQUESTS = 60; // 每分钟最多60次请求（视频播放+图片代理会产生大量请求）
  // 追踪的 IP 上限：扫描/爬虫会带来大量一次性 IP，无上限则 Map 只增不减
  const MAX_TRACKED_IPS = 5000;

  /** 规模兜底：按「最久未活跃」顺序逐出一批（Map 顺序由下方重排维护） */
  const evictOldest = (count) => {
    let removed = 0;
    for (const key of requests.keys()) {
      requests.delete(key);
      if (++removed >= count) break;
    }
  };

  return (ip) => {
    // Vitest 单测会短时间触发大量解析请求，避免误触生产限流逻辑
    if (process.env.VITEST === "true") {
      return true;
    }
    const now = Date.now();
    // 真实客户端 IP：不是链里客户端自带的第一个值（见 clientIpFromChain）
    const realIp = clientIpFromChain(ip) || "unknown";
    const userRequests = requests.get(realIp) || [];

    // 清理过期请求
    const recentRequests = userRequests.filter(time => now - time < WINDOW_SIZE);

    if (recentRequests.length >= MAX_REQUESTS) {
      logThrottled(`handler-rate-limit:${realIp}`, 60000, () => `Rate limit exceeded for IP: ${realIp}`);
      return false; // 超出限制
    }

    recentRequests.push(now);
    if (requests.size >= MAX_TRACKED_IPS) {
      evictOldest(Math.ceil(MAX_TRACKED_IPS / 8));
    }
    // 先删后写：Map 顺序保持为「最近活跃」，供规模兜底按序淘汰
    requests.delete(realIp);
    requests.set(realIp, recentRequests);
    logger.log(`Request allowed for IP: ${realIp}, count: ${recentRequests.length}/${MAX_REQUESTS}`);
    return true; // 允许请求
  };
})();

// ---------------------------------------------------------------------------
// 日志合并：同一 key 在窗口内只打第一条，被压掉的条数附在下一条末尾。
// 用于「同一个来源在短时间内重复触发同一种拒绝」的场景——被刷的分平台路由
// 曾 29 分钟打出 11,217 行（占当日日志 88%），把真正有用的流水全淹了。
// ---------------------------------------------------------------------------
const throttleState = new Map(); // key → { at, suppressed }
const THROTTLE_MAX_KEYS = 2000;

/**
 * @param {string} key 合并键（如 `blocked-route:bilibili:<ip>`）
 * @param {number} intervalMs 合并窗口
 * @param {() => string} buildMessage 仅在真正落日志时才构造文案
 * @returns {boolean} 本次是否落了日志
 */
export function logThrottled(key, intervalMs, buildMessage) {
  const now = Date.now();
  const state = throttleState.get(key);
  if (state && now - state.at < intervalMs) {
    state.suppressed += 1;
    return false;
  }
  const suppressed = state ? state.suppressed : 0;
  const message = buildMessage();
  logger.warn(
    suppressed > 0
      ? `${message}（此前 ${Math.round(intervalMs / 1000)} 秒内另有 ${suppressed} 次同类已合并）`
      : message
  );
  throttleState.delete(key);
  throttleState.set(key, { at: now, suppressed: 0 });
  if (throttleState.size > THROTTLE_MAX_KEYS) {
    let removed = 0;
    for (const k of throttleState.keys()) {
      throttleState.delete(k);
      if (++removed >= Math.ceil(THROTTLE_MAX_KEYS / 8)) break;
    }
  }
  return true;
}

export function _resetLogThrottleForTests() {
  throttleState.clear();
}

const envInt = (name, fallback) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};

// ---------------------------------------------------------------------------
// 来源识别：先从 x-forwarded-for 链里找出真实客户端，再把 IPv6 归并到 /64。
// 同一条宽带下的 IPv6 临时地址会在同一 /64 内轮换，按整地址计数的话
// 换一个接口标识就得到一个全新的配额，限频形同虚设。
// ---------------------------------------------------------------------------

/**
 * 会在 x-forwarded-for 链尾各追加一跳的可信代理层数。
 * 线上链路：客户端 → EdgeOne → OpenResty → 本应用。EdgeOne 追加真实客户端 IP
 *（客户端自带的 XFF 原样保留在它前面），OpenResty 再追加 EdgeOne 节点 IP。
 */
const TRUSTED_PROXY_HOPS = envInt("TRUSTED_PROXY_HOPS", 2);

/**
 * x-forwarded-for 链里的真实客户端 IP：倒数第 TRUSTED_PROXY_HOPS 跳。
 *
 * 不能取第一跳——那是客户端想写什么就写什么的。2026-12-26 线上实测：自带
 * `x-forwarded-for: 198.51.100.99` 的请求到达本应用时是
 * `198.51.100.99, 120.229.89.123, 223.109.1.187`（真实客户端在倒数第二跳），
 * 按第一跳取的话，限频与黑名单都能靠每个请求换一个随机头绕过。
 * 跳数不足说明没经过这么多层代理（直连源站 / 本地 / 单测），
 * 此时最后一跳就是最近一层可信代理记录下的对端地址。
 */
export function clientIpFromChain(ip) {
  const hops = String(ip ?? "")
    .split(",")
    .map((hop) => hop.trim().toLowerCase().replace(/^\[|\]$/g, ""))
    .filter(Boolean);
  if (!hops.length) return "";
  return hops[Math.max(0, hops.length - TRUSTED_PROXY_HOPS)];
}

/** 把 IPv6 文本展开成 8 组小写十六进制（还原 :: 压缩与前导零）；不是合法 IPv6 返回 null */
function expandIpv6(ip) {
  const s = String(ip).toLowerCase();
  if (!s.includes(":") || !/^[0-9a-f:.]+$/.test(s)) return null;
  let head = s;
  let tail = [];
  const v4 = s.match(/^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/);
  if (v4) {
    const octets = v4[2].split(".").map(Number);
    if (octets.some((n) => n > 255)) return null;
    head = v4[1];
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
    tail = [
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16),
    ];
  }
  const parts = head.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];
  const groups = [...left, ...right, ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const missing = 8 - groups.length;
  if (missing < 0 || (missing > 0 && parts.length !== 2)) return null;
  // 统一写法：去掉各组的前导零（08a5 → 8a5），压缩写法与展开写法才能归到同一个键
  const norm = (g) => parseInt(g, 16).toString(16);
  return [
    ...left.map(norm),
    ...Array(missing).fill("0"),
    ...right.map(norm),
    ...tail.map(norm),
  ];
}

/** IPv6 的 /64 前缀（前 4 组）；非 IPv6 或无法解析返回 null */
function ipv6Prefix64(ip) {
  const groups = expandIpv6(ip);
  return groups ? groups.slice(0, 4).join(":") : null;
}

/** 限频/黑名单用的来源键：IPv4 原样，IPv6 归并到 /64 */
export const rateLimitKey = (ip) => {
  const client = clientIpFromChain(ip);
  if (!client) return "unknown";
  if (!client.includes(":")) return client;
  const prefix = ipv6Prefix64(client);
  return prefix ? `${prefix}::/64` : client;
};

// ---------------------------------------------------------------------------
// 接口限频（2026-12-26）。背景：分平台路由被脚本 29 分钟刷了 11,217 次，
// 第三方 App 把旧接口当通用入口；而解析/图片/视频代理此前只有 /api/parse
// 的 60 次/分钟一道限制，两个代理完全不限。
// 口径：
// - 按「来源 IP 的请求速率」限制，不是按用户的次数配额——解析本身不设配额，
//   窗口滚过即恢复；
// - 多级滑动窗口：短窗（10s）压死循环突发，长窗（1 分钟 / 1 小时）压持续高频；
// - 阈值取在「明显不是人在用」的量级：线上重度真实用户峰值为 1 分钟 7 次、
//   6 秒内 5 次解析，阈值均在 3 倍以上，正常使用不会触发；
// - 被拒的请求不计数（不延长惩罚期，也保证单个 key 的内存有界）。
// 各阈值可用环境变量覆盖。
// ---------------------------------------------------------------------------
const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const API_RATE_LIMITS = {
  parse: {
    windows: [
      { max: envInt("RATE_LIMIT_PARSE_BURST", 10), windowMs: 10 * SECOND },
      { max: envInt("RATE_LIMIT_PARSE_PER_MIN", 30), windowMs: MINUTE },
      { max: envInt("RATE_LIMIT_PARSE_PER_HOUR", 300), windowMs: 60 * MINUTE },
    ],
  },
  // 一页图文结果会并发加载十来张图，阈值比解析宽
  image: {
    windows: [
      { max: envInt("RATE_LIMIT_IMAGE_BURST", 60), windowMs: 10 * SECOND },
      { max: envInt("RATE_LIMIT_IMAGE_PER_MIN", 120), windowMs: MINUTE },
    ],
  },
  // 浏览器 seek / 分片会产生多次 Range 请求
  "video-proxy": {
    windows: [
      { max: envInt("RATE_LIMIT_VIDEO_BURST", 60), windowMs: 10 * SECOND },
      { max: envInt("RATE_LIMIT_VIDEO_PER_MIN", 180), windowMs: MINUTE },
    ],
  },
  // 已关闭的分平台接口：本身必 403，只是不让它被无限制刷
  blocked: {
    windows: [
      { max: envInt("RATE_LIMIT_BLOCKED_BURST", 15), windowMs: 10 * SECOND },
      { max: envInt("RATE_LIMIT_BLOCKED_PER_MIN", 30), windowMs: MINUTE },
    ],
  },
};

const RATE_LIMIT_MAX_TRACKED = 5000;

/**
 * 创建独立的限频器（默认实例见 checkApiRateLimit；测试可各建一个避免串状态）。
 * @returns {(route: string, clientIP: string, now?: number) => { ok: boolean, retryAfter: number }}
 *  retryAfter 单位秒，仅在 ok=false 时有意义。
 */
export function createApiRateLimiter() {
  const hits = new Map(); // key → 被放行的请求时刻（升序）
  const check = (route, clientIP, now = Date.now()) => {
    const rule = API_RATE_LIMITS[route];
    if (!rule) return { ok: true, retryAfter: 0 };
    const key = `${route}|${rateLimitKey(clientIP)}`;
    const maxWindowMs = Math.max(...rule.windows.map((w) => w.windowMs));
    const times = (hits.get(key) || []).filter((t) => now - t < maxWindowMs);

    let retryAfterMs = 0;
    for (const w of rule.windows) {
      let count = 0;
      for (let i = times.length - 1; i >= 0 && now - times[i] < w.windowMs; i--) {
        count += 1;
      }
      if (count >= w.max) {
        // 窗口内最早的一条滑出窗口后才腾出名额
        const oldest = times[times.length - count];
        retryAfterMs = Math.max(retryAfterMs, oldest + w.windowMs - now);
      }
    }
    if (retryAfterMs > 0) {
      if (hits.has(key)) hits.set(key, times);
      return { ok: false, retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    times.push(now);
    hits.delete(key);
    hits.set(key, times);
    if (hits.size > RATE_LIMIT_MAX_TRACKED) {
      let removed = 0;
      for (const k of hits.keys()) {
        hits.delete(k);
        if (++removed >= Math.ceil(RATE_LIMIT_MAX_TRACKED / 8)) break;
      }
    }
    return { ok: true, retryAfter: 0 };
  };
  /** 清空计数（仅测试使用） */
  check.reset = () => hits.clear();
  return check;
}

export const checkApiRateLimit = createApiRateLimiter();

export function _resetRateLimitsForTests() {
  checkApiRateLimit.reset();
}

// URL 验证函数
export const isValidUrl = (string) => {
  try {
    new URL(string);
    return true;
  } catch (error) {
    // 截断原始输入进日志，便于定位用户实际提交了什么
    const preview = String(string ?? '').slice(0, 200);
    logger.warn(`Invalid URL provided: ${error.message} (input: "${preview}")`);
    return false;
  }
};

/**
 * 补全用户输入的协议头。
 *
 * 线上实证（2026-11-21~24 72h 内 25 次）：用户直接粘贴
 * 「www.acfun.cn/v/ac16803480」这类没有 scheme 的链接，`new URL()` 直接抛错，
 * 用户只拿到「无效的URL格式」，完全不知道哪里错了。
 *
 * 规则收得很窄：
 * - 已带协议的（http/https 等）一律原样返回，不覆盖用户的选择；
 * - 只有「字母数字开头的域名标签 + 至少一个点 + 字母顶级域（可带端口）」才补
 *   https://，裸 IPv4（如 127.0.0.1:8080/x）不会被补全——不给试探内网的输入
 *   顺手打开口子；
 * - 其余输入原样返回，仍由 isValidUrl 报错。
 */
export const normalizeInputUrl = (input) => {
  const raw = String(input ?? "").trim();
  if (!raw) return raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  if (/^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d{1,5})?(\/|$)/i.test(raw)) {
    return `https://${raw}`;
  }
  return raw;
};

// URL 清理函数 - 防止SSRF攻击
export const sanitizeUrl = (url) => {
  try {
    const parsedUrl = new URL(url);

    // 仅允许 http/https scheme
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Blocked scheme: ${parsedUrl.protocol}`);
    }

    // 防止访问内网地址
    // new URL() 对 IPv6 保留方括号，统一去掉
    const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    // 精确匹配的主机名
    const blockedExact = [
      'localhost',
      '127.0.0.1',
      '0.0.0.0',
      '::1',
      '::',
      '0:0:0:0:0:0:0:1',
      '0:0:0:0:0:0:0:0',
    ];

    if (blockedExact.includes(hostname)) {
      throw new Error(`Blocked hostname: ${hostname}`);
    }

    // 前缀匹配 — IPv4 私有段 + 链路本地
    const blockedPrefixes = [
      '10.',
      '172.16.', '172.17.', '172.18.', '172.19.',
      '172.20.', '172.21.', '172.22.', '172.23.',
      '172.24.', '172.25.', '172.26.', '172.27.',
      '172.28.', '172.29.', '172.30.', '172.31.',
      '192.168.',
      '169.254.',          // 链路本地 / 云元数据端点
    ];

    // IPv4-mapped IPv6 私有地址（URL标准化后 ::ffff:x.x.x.x 变为 ::ffff:hex）
    const blockedIPv4MappedPrefixes = [
      '::ffff:7f00:',     // ::ffff:127.0.0.1 → ::ffff:7f00:1
      '::ffff:a:',        // ::ffff:10.x.x.x → ::ffff:a:*
      '::ffff:ac10:',     // ::ffff:172.16.x.x → ::ffff:ac10:*
      '::ffff:c0a8:',     // ::ffff:192.168.x.x → ::ffff:c0a8:*
      '::ffff:a9fe:',     // ::ffff:169.254.x.x → ::ffff:a9fe:*
    ];

    // IPv6 私有地址段前缀匹配
    const blockedIPv6Prefixes = [
      'fc00:', 'fd00:',     // 唯一本地地址 (ULA)
      'fe80:',             // 链路本地
    ];

    for (const prefix of blockedPrefixes) {
      if (hostname.startsWith(prefix)) {
        throw new Error(`Blocked hostname: ${hostname}`);
      }
    }

    for (const prefix of blockedIPv4MappedPrefixes) {
      if (hostname.startsWith(prefix)) {
        throw new Error(`Blocked IPv4-mapped hostname: ${hostname}`);
      }
    }

    for (const prefix of blockedIPv6Prefixes) {
      if (hostname.startsWith(prefix)) {
        throw new Error(`Blocked IPv6 hostname: ${hostname}`);
      }
    }

    return parsedUrl.toString();
  } catch (error) {
    logger.warn('URL sanitization failed:', error.message);
    return null;
  }
};

// 安全获取客户端IP
export const getClientIP = (request) => {
  return request.headers.get('x-forwarded-for') ||
         request.headers.get('x-real-ip') ||
         request.headers.get('cf-connecting-ip') ||
         'unknown';
};

// ---------------------------------------------------------------------------
// IP 黑名单：拦截绕过前端、直连解析接口的高频爬虫/脚本。
// 命中后的处理见各入口：JSON 接口返回蜜罐（honeypot.ts），图片/视频代理 403。
// - BLOCKED_IPV6_PREFIXES：按 /64 段拉黑（IPv6 临时地址在同一 /64 内轮换，
//   按整地址拉黑换个标识就绕过），填写前 4 组；
// - BLOCKED_IPS：低频单 IP 精确匹配（IPv4，或不需要整段拉黑的 IPv6）。
// 入口同时有 middleware 与 createApiHandler 两处，名单在此唯一维护。
// 新增来源：先在日志里确认是脚本行为（未认证连发 / 对必 403 的接口无退避重试），
// 再加进来，并在旁边写明依据。
// ---------------------------------------------------------------------------
const BLOCKED_IPV6_PREFIXES = new Set([
  "240e:465:5d60:e459",
  "2409:8d34:26:674c",
  // 2026-12-22 18:31–19:00：单地址 29 分钟请求 /api/bilibili 11,217 次
  //（448 个抖音链接各重试约 25 次，无退避），同刻其 IPv4 出口见下方 223.73.221.226
  "2409:8a55:5150:a1",
  // 2026-11 / 2026-12：未认证批量解析，1 分钟内 10–11 连发（5 天 54 次）
  "2408:8207:60c4:4ad0",
  // 2026-12-27 / 29：与上方 2408:8207:60c4:4ad0 同运营商段但换 /64，
  // 同前缀内轮换 IPv6 隐私地址，6 波共 37 条不同抖音短链未认证连发（5–10 条/2–3s）
  "2408:8207:60c2:74a0",
  // 2026-12-27 20:22：与上方同批 5 个抖音短链、同一时刻的另一出口（5 条/2.2s）
  "2408:822e:bed3:35a0",
  // 2026-12-28 12:47：同一条微博视频 52 秒内 6 次未认证重试，无退避
  "2409:894a:5c6d:870",
]);
const BLOCKED_IPS = new Set([
  "120.42.187.174",
  "110.248.71.229",
  "2409:8a34:4e86:73d0:80b2:7e98:30b9:743",
  "62.234.27.235",
  "27.149.93.103",
  // 2026-12-22：与上方 2409:8a55:5150:a1 同一脚本的 IPv4 出口（同刻 179 次）
  "223.73.221.226",
  // 2026-12-21→25：阿里云主机，4 天 20 次未认证解析
  "8.134.181.230",
  // 2026-12-29 17:06：9 个不同抖音短链 2.4 秒内未认证连发
  "125.34.123.181",
]);

/**
 * 判断客户端 IP 是否命中黑名单。
 * - x-forwarded-for 可能是 "ip1, ip2" 链，取真实客户端所在的倒数第二跳（见 clientIpFromChain）
 * - 清洗：去引号/空白/括号、转小写
 * - 匹配：精确（Set）→ IPv6 按 /64 前缀（展开后再比，压缩/大小写写法不影响）
 */
export const isBlockedIP = (ip) => {
  if (!ip) return false;
  const first = clientIpFromChain(ip);
  if (!first) return false;
  if (BLOCKED_IPS.has(first)) return true;
  if (!first.includes(":")) return false;
  const prefix = ipv6Prefix64(first);
  return !!prefix && BLOCKED_IPV6_PREFIXES.has(prefix);
};

// CORS 头生成 — 仅允许 *.shenzjd.com
const ALLOWED_ORIGIN_SUFFIX = '.shenzjd.com';

export const getCorsHeaders = (origin) => {
  if (!origin || typeof origin !== 'string') return {};
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    if (hostname === 'shenzjd.com' || hostname.endsWith(ALLOWED_ORIGIN_SUFFIX)) {
      return { 'Access-Control-Allow-Origin': origin };
    }
  } catch {
    // 无效的 origin，不返回 CORS 头
  }
  return {};
};

// 标准API响应格式
export const createResponse = (code, msg, data = null) => {
  const response = { code, msg };
  if (data !== null) {
    response.data = data;
  }
  return response;
};

// 错误响应
export const errorResponse = (msg, code = 400) => {
  return createResponse(code, msg);
};

// 服务器错误响应
// 对外只返回固定文案，不透传 error.message，避免泄漏内部实现细节
// （如被 SSRF 防护拦下的内网地址、库版本、文件路径），形成探测回带通道。
// 错误详情在此记入日志，确保可排查。
export const serverErrorResponse = (error) => {
  logger.error("服务器错误:", error?.message || "unknown error");
  return createResponse(500, "服务器内部错误");
};

// 解析失败响应
export const parseErrorResponse = (msg = "解析失败") => {
  return createResponse(400, msg);
};