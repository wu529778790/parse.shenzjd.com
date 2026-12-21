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
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { VIDEO_PLATFORMS } from "@/config/video-platforms";

const VALID_PLATFORM_KEYS = new Set<string>(Object.keys(VIDEO_PLATFORMS));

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
