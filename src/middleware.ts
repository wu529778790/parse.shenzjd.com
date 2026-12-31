/**
 * 全局 middleware：
 *
 * 1. Server Action 探测短路——本应用完全没有使用 React Server Actions
 *    （全仓无 "use server"），带 Next-Action 头的请求、或非 /api/ 路径的
 *    无头 POST 探测（Next 内部同样会打 Failed to find Server Action 刷屏），
 *    一律在路由解析前直接 403 / 405 短路，不记日志。
 * 2. 未知平台页短路——`/platform/[key]` 设了 `dynamicParams = false`，Next 15
 *    在收到不在 `VIDEO_PLATFORMS` 里的未知 key 时（如 `/platform/xiaohongshu`、
 *    `/platform/douyin%5C`）会在内部抛 `NoFallbackError` 并打 3 行堆栈到 stderr
 *    （2026-12 线上 79 次 / 237 行）。这里提前 404 短路，保持状态码一致且清零噪音。
 * 3. /api/* 入口防护（2026-12-26）——所有对外接口的第一道闸，在路由解析前完成：
 *    - IP 黑名单：JSON 接口返回蜜罐、图片/视频代理 403，不进入路由处理；
 *    - 已关闭的分平台接口（/api/douyin 等）直接 403。此前在路由处理函数里拒绝并
 *      逐条记日志，单个脚本 29 分钟刷了 11,217 行（占当日日志 88%）；
 *    - 未知的 /api/ 路径（扫描器的 /api/.env、/api/config.json 等）直接 404 JSON，
 *      不再渲染整页 404；
 *    - parse / image / video-proxy 按来源 IP 限频（阈值见 api-utils 的
 *      API_RATE_LIMITS），超限 429 + Retry-After。
 *    被拒的请求按来源合并记日志（logThrottled），保留可观测性又不被刷量淹没。
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  VIDEO_PLATFORMS,
  HIDDEN_PLATFORM_KEYS,
} from "@/config/video-platforms";
import { BLOCKED_PLATFORM_ROUTES } from "@/lib/blocked-platform-routes";
import {
  checkApiRateLimit,
  clientIpFromChain,
  getClientIP,
  getCorsHeaders,
  isBlockedIP,
  logThrottled,
  rateLimitKey,
} from "@/lib/api-utils";
import { honeypotResponse } from "@/lib/honeypot";
import { normalizeResult } from "@/lib/normalize-result";

// 隐藏平台（Cookie 依赖，lib/cookieRequiredPlatforms.ts）的 /platform/<key> 页一并 404
const VALID_PLATFORM_KEYS = new Set<string>(
  Object.keys(VIDEO_PLATFORMS).filter(
    (key) => !HIDDEN_PLATFORM_KEYS.includes(key)
  )
);

/** 走限频的对外接口（名字即 API_RATE_LIMITS 的键） */
const RATE_LIMITED_API_ROUTES = new Set(["parse", "image", "video-proxy"]);
/** 不限频、原样放行的对外接口（health 供探活，stats 有独立密钥，config/engines 为只读配置） */
const OPEN_API_ROUTES = new Set(["health", "stats", "config", "engines"]);

/** 同一来源的同类拒绝日志的合并窗口 */
const LOG_MERGE_WINDOW_MS = 10 * 60 * 1000;

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

/** 取 /api/ 之后的第一段作为接口名（"/api/parse/" 这类带尾斜杠的也算 parse） */
function apiRouteName(pathname: string): string {
  return pathname.slice("/api/".length).split("/")[0].toLowerCase();
}

function jsonResponse(
  req: NextRequest,
  status: number,
  body: unknown,
  extra: Record<string, string> = {}
) {
  const headers: Record<string, string> = { ...JSON_HEADERS, ...extra };
  // getCorsHeaders 是 JS 模块导出，返回类型的推断结果不适合直接展开，这里取出值再写入
  const cors = getCorsHeaders(req.headers.get("origin") || "") as unknown as
    | Record<string, string | undefined>
    | undefined;
  const corsOrigin = cors?.["Access-Control-Allow-Origin"];
  if (typeof corsOrigin === "string") {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
  }
  return NextResponse.json(body, { status, headers });
}

/** /api/* 的入口防护；返回 null 表示放行到路由处理 */
function guardApi(
  req: NextRequest,
  pathname: string
): NextResponse | null {
  const name = apiRouteName(pathname);
  const clientIP = getClientIP(req);

  // IP 黑名单（名单见 api-utils.js）：JSON 接口给蜜罐让脚本误以为成功；
  // 图片/视频代理回的是二进制，套不了蜜罐，直接 403
  if (isBlockedIP(clientIP)) {
    logThrottled(
      `blocked-ip:${rateLimitKey(clientIP)}`,
      LOG_MERGE_WINDOW_MS,
      () => `黑名单 IP 被拦截: ip=${clientIP} path=${pathname}`
    );
    if (name === "image" || name === "video-proxy") {
      return new NextResponse("Forbidden", { status: 403 });
    }
    return jsonResponse(
      req,
      200,
      normalizeResult(honeypotResponse(name, clientIpFromChain(clientIP)))
    );
  }

  if (BLOCKED_PLATFORM_ROUTES[name]) {
    const limited = checkApiRateLimit("blocked", clientIP);
    logThrottled(
      `blocked-route:${name}:${rateLimitKey(clientIP)}`,
      LOG_MERGE_WINDOW_MS,
      () => `分平台接口对外访问被拒绝: route=${name} ip=${clientIP}`
    );
    if (!limited.ok) {
      return jsonResponse(
        req,
        429,
        { code: 429, msg: "请求过于频繁，请稍后再试" },
        { "Retry-After": String(limited.retryAfter) }
      );
    }
    return jsonResponse(req, 403, {
      code: 403,
      msg: "该接口已合并到统一解析入口，请改用 /api/parse?url=<分享链接>",
    });
  }

  if (!RATE_LIMITED_API_ROUTES.has(name) && !OPEN_API_ROUTES.has(name)) {
    return jsonResponse(req, 404, { code: 404, msg: "Not Found" });
  }

  if (RATE_LIMITED_API_ROUTES.has(name)) {
    const limited = checkApiRateLimit(name, clientIP);
    if (!limited.ok) {
      logThrottled(
        `rate-limited:${name}:${rateLimitKey(clientIP)}`,
        LOG_MERGE_WINDOW_MS,
        () =>
          `接口限频: route=${name} ip=${clientIP} retryAfter=${limited.retryAfter}s`
      );
      return jsonResponse(
        req,
        429,
        { code: 429, msg: "请求过于频繁，请稍后再试" },
        { "Retry-After": String(limited.retryAfter) }
      );
    }
  }

  return null;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

export function middleware(req: NextRequest) {
  if (req.headers.get("Next-Action")) {
    return new NextResponse(null, { status: 403 });
  }

  const pathname =
    req.nextUrl?.pathname ||
    (req.url ? new URL(req.url).pathname : "");

  // 非 /api/ 路由均无 POST 业务（本站无 Server Actions），直接 405 防止无头 POST 探测刷屏
  if (req.method === "POST" && pathname && !pathname.startsWith("/api/")) {
    return new NextResponse(null, { status: 405 });
  }

  // /api/* 入口防护：黑名单 / 已关闭的分平台接口 / 未知接口 / 限频
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    const rejected = guardApi(req, pathname);
    if (rejected) return rejected;
  }

  // /platform/<key> 单段路径：未知 key 直接 404，绕开 Next 15 dynamicParams=false 的 NoFallbackError 刷屏
  if (pathname.startsWith("/platform/")) {
    const rest = pathname.slice("/platform/".length);
    if (rest && !rest.includes("/")) {
      let decoded = rest;
      try {
        decoded = decodeURIComponent(rest);
      } catch {
        /* 含非法百分号编码，原样保留进入未知集合 */
      }
      if (!VALID_PLATFORM_KEYS.has(decoded)) {
        return new NextResponse(null, { status: 404 });
      }
    } else if (rest) {
      return new NextResponse(null, { status: 404 });
    }
  }

  return NextResponse.next();
}
