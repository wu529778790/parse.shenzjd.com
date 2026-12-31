/**
 * 统一视频解析入口
 * 支持两种调用方式:
 * 1. ?url=分享链接
 * 2. ?source=平台&id=视频ID
 *
 * 参考: https://github.com/wujunwei928/parse-video
 */

import { createApiHandler, safeStatus, enforceParseAccess } from "@/lib/api-middleware";
import {
  logger,
  rateLimit,
  getClientIP,
  getCorsHeaders,
  isBlockedIP,
  errorResponse,
  logThrottled,
  rateLimitKey,
} from "@/lib/api-utils";
import { normalizeResult } from "@/lib/normalize-result";
import {
  identifyPlatform,
  getPlatformName,
  PLATFORM_INFO,
} from "@/lib/platforms";
import { isBlockedText } from "@/lib/blockedPlatforms";
import { public17Parse } from "@/lib/douyinFallback";
import { getPlatformParser } from "@/lib/platformRoutes";
import { honeypotResponse } from "@/lib/honeypot";
import {
  getCookieGateError,
  COOKIE_REQUIRED_PLATFORMS,
} from "@/lib/cookieRequiredPlatforms";
import { verifyDirectUrl } from "@/lib/verifyUrl";
import {
  getNegativeCache,
  isDeterministicFailure,
  putNegativeCache,
} from "@/lib/negative-cache";

// 导入各平台解析器
import { parseKuaishou } from "@/lib/kuaishouCore";

/** 同一来源的同类拒绝日志的合并窗口（与 middleware 一致） */
const LOG_MERGE_WINDOW_MS = 10 * 60 * 1000;

// 平台解析器映射（优先于 route 模块的注册函数）
const platformParsers = {
  kuaishou: parseKuaishou,
  // 可以继续添加其他平台
};

// 获取平台对应的解析函数
async function getParser(platform) {
  // 如果有直接注册的解析器
  if (platformParsers[platform]) {
    return platformParsers[platform];
  }

  // 动态导入对应平台的路由解析器（映射统一维护在 lib/platformRoutes.js）
  return await getPlatformParser(platform);
}

// 统一解析入口
async function unifiedParser(input, options = {}) {
  try {
    // 方式1: 直接传入 URL
    if (typeof input === "string" && (input.includes("://") || input.includes("."))) {
      // 付费/DRM 平台黑名单（腾讯视频/爱奇艺/优酷/Netflix 等）：
      // 在平台识别之前拦截，给用户明确提示而不是白费流量解析失败
      const blockedName = isBlockedText(input);
      if (blockedName) {
        logger.log(`黑名单拦截: ${blockedName}（${input.slice(0, 60)}）`);
        return {
          code: 400,
          msg: `暂不支持解析${blockedName}的内容（会员/付费/DRM 保护）`,
        };
      }

      const platform = identifyPlatform(input);

      if (!platform) {
        return {
          code: 400,
          msg: "无法识别的视频平台，请确保链接格式正确",
        };
      }

      logger.log(`识别到平台: ${platform} (${getPlatformName(platform)})`);

      // Cookie 依赖平台闸门：env 未配置齐全时直接拒绝（在负缓存之前，
      // 保证配置变更即时生效，不被 5 分钟负缓存挡住）
      const cookieGateError = getCookieGateError(platform);
      if (cookieGateError) {
        logger.log(`Cookie 闸门拦截: ${platform}（未配置 ${COOKIE_REQUIRED_PLATFORMS[platform]?.envKeys.join(",")}）`);
        return cookieGateError;
      }

      // 确定性失败的短期负缓存：同一条链接短时间内反复解析直接返回上次结论
      const negativeHit = getNegativeCache(input);
      if (negativeHit) {
        logger.log(`命中确定性失败负缓存: ${platform}`);
        return negativeHit;
      }

      const parser = await getParser(platform);
      if (!parser) {
        return {
          code: 404,
          msg: `暂不支持 ${getPlatformName(platform)} 平台的统一解析，请使用单独的接口`,
        };
      }

      // 调用对应的解析函数
      let result = await parser(input);
      // 快手备用通道：主解析失败（页面结构变化/反爬）时，用 17change 公共 API 兜底
      // （参考 video-unwatermark webparser 引擎，实测对快手可用）
      if (
        platform === "kuaishou" &&
        (!result || result.code !== 200) &&
        typeof input === "string" &&
        input.includes("://")
      ) {
        try {
          const fb = await public17Parse(input);
          if (fb.ok && fb.url) {
            logger.log(`快手主解析失败，公共 API 兜底命中（${fb.key}）`);
            result = {
              code: 200,
              msg: "解析成功",
              data: {
                photoUrl: fb.url,
                caption: fb.title || "视频",
                coverUrl: fb.cover || "",
                authorName: fb.author || "",
                source: fb.key,
              },
            };
          }
        } catch (error) {
          logger.warn(`快手公共 API 兜底异常: ${error.message}`);
        }
      }
      // 直链有效性验证（保守策略：仅明确 404/410 判坏链，403/超时等不确定一律不阻断）
      if (result?.code === 200 && result?.data) {
        const urlKey = typeof result.data.url === "string" ? "url" : typeof result.data.photoUrl === "string" ? "photoUrl" : null;
        const direct = urlKey ? result.data[urlKey] : "";
        if (direct && direct.startsWith("http")) {
          try {
            const v = await verifyDirectUrl(direct);
            if (v.ok === false) {
              // host 一起打出来：区分「真死链」与「CDN 防盗链误判」（2026-11 日志
              // 复盘发现只有状态码无法归因，douyinvod 类 host 若反复出现即误判未除）
              let vHost = "";
              try {
                vHost = new URL(direct).hostname;
              } catch {
                /* 理论上不会发生（direct 已过 startsWith("http")） */
              }
              logger.warn(
                `[verify] 平台 ${platform} 直链失效 (HTTP ${v.status}) host=${vHost}，已置空 URL`
              );
              result.data[urlKey] = undefined;
              // 若置空后已无任何可播放/可下载媒体（非图集、非多P），不要当作 200 成功
              // 返回并写入 24h 共享缓存（2026-12 线上抖音/快手直链 404 后仍命中坏缓存）。
              const hasFallbackMedia =
                (Array.isArray(result.data.images) &&
                  result.data.images.length > 0) ||
                (Array.isArray(result.data.videos) &&
                  result.data.videos.length > 0);
              if (!hasFallbackMedia) {
                result.code = 201;
                // 这类失效是确定性的（同一链接重试稳定复现），文案不再引导「稍后重试」
                result.msg = "视频直链已失效：内容可能已删除、设为私密或受平台限制，重新解析通常无效";
              } else {
                result.msg = result.msg || "解析成功";
              }
            }
          } catch (e) {
            logger.warn(`[verify] 平台 ${platform} 直链验证异常: ${e.message}`);
          }
        }
      }

      if (result && result.platform === undefined) {
        result.platform = platform;
      }
      if (isDeterministicFailure(result)) {
        putNegativeCache(input, result);
      }
      return result;
    }

    // 方式2: 平台 + ID
    if (typeof input === "string" && options.source && options.id) {
      const platform = options.source.toLowerCase();
      const info = PLATFORM_INFO[platform];

      if (!info) {
        return {
          code: 400,
          msg: `未知平台: ${platform}`,
        };
      }

      if (!info.supportsIdParse) {
        return {
          code: 400,
          msg: `${info.name} 平台不支持通过 ID 解析，请使用分享链接`,
        };
      }

      const parser = await getParser(platform);
      if (!parser) {
        return {
          code: 404,
          msg: `暂不支持 ${info.name} 平台`,
        };
      }

      // 有些解析器支持直接传 ID
      if (parser.parseVideoId) {
        return await parser.parseVideoId(options.id);
      }

      return {
        code: 400,
        msg: `${info.name} 解析器暂不支持 ID 解析模式`,
      };
    }

    return {
      code: 400,
      msg: "参数错误：需要提供 URL 或 平台+ID",
    };
  } catch (error) {
    logger.error("统一解析器错误:", error);
    return {
      code: 500,
      msg: "服务器内部错误",
    };
  }
}

// GET 请求处理
export async function GET(request) {
  const corsHeaders = getCorsHeaders(request.headers.get('origin') || '');
  const { searchParams } = new URL(request.url);

  // 方式1: ?url=xxx
  const url = searchParams.get("url");

  // 方式2: ?source=xxx&id=xxx
  const source = searchParams.get("source");
  const id = searchParams.get("id");

  if (!url && !source) {
    return Response.json(
      {
        code: 400,
        msg: "参数缺失：请提供 url 参数 或 source+id 参数",
        usage: {
          "方式1(推荐)": "/api/parse?url=分享链接",
          "方式2": "/api/parse?source=douyin&id=视频ID",
        },
        supportedPlatforms: Object.entries(PLATFORM_INFO)
          .filter(([, info]) => info.supportsIdParse)
          .map(([key, info]) => ({
            platform: key,
            name: info.name,
            supportsIdParse: true,
          })),
      },
      {
        status: safeStatus(400),
        headers: corsHeaders,
      }
    );
  }

  if (url) {
    // 进程内存缓存（shouldCache）仍禁用：平台路由写入的条目缺 platform 字段，
    // 外层直接命中会绕过 unifiedParser 的 platform 补充逻辑。
    // 改用独立命名空间的共享结果缓存（sharedCache）：缓存补全 platform 后的
    // 最终归一化结果，Cloudflare Cache API 跨 isolate 共享，TTL 24h，命中时
    // 探测直链防签名过期——分享链接被好友再打开时不再全量重新解析。
    // 见 lib/result-cache.js 与 api-middleware.ts 的 sharedCache 分支
    return createApiHandler((url) => unifiedParser(url), {
      shouldCache: false,
      sharedCache: true,
    })(request);
  }

  if (source && id) {
    // source+id 路径也受速率限制保护
    const clientIP = getClientIP(request);
    // IP 黑名单（与中间件一致）：命中返回 200 + 蜜罐结构化数据（宣传公众号）。
    // 正常情况下中间件已按来源 IP 先行拦截，这里是不经过中间件时的纵深防御
    if (isBlockedIP(clientIP)) {
      logThrottled(
        `blocked-ip:${rateLimitKey(clientIP)}`,
        LOG_MERGE_WINDOW_MS,
        () => `黑名单 IP 命中蜜罐(source+id): ip=${clientIP}`
      );
      return Response.json(
        normalizeResult(honeypotResponse(source)),
        { status: 200, headers: corsHeaders }
      );
    }
    if (!rateLimit(clientIP)) {
      return Response.json(
        { code: 429, msg: "请求过于频繁，请稍后再试" },
        {
          status: safeStatus(429),
          headers: { ...corsHeaders, "Retry-After": "60" },
        }
      );
    }

    // 与统一入口同口径：微信认证（无任何计费/配额校验）。
    // 此前本分支没有任何鉴权（历史上是给小程序预留的），既是「登录才能解析」的旁路，
    // 也是绕过门禁的口子；2026-09-18 收口到与 /api/parse?url= 一致的认证链路
    //（小程序带 Bearer token 同样能过，无需身份特判）。
    if (process.env.VITEST !== "true") {
      const access = await enforceParseAccess(request);
      if (!access.allowed) {
        logger.warn(`未认证解析被拒绝(source+id): ip=${clientIP}`);
        return Response.json(errorResponse(access.message, access.status), {
          status: safeStatus(access.status),
          headers: corsHeaders,
        });
      }
    }

    const result = normalizeResult(await unifiedParser("", { source, id }));
    return Response.json(result, {
      status: safeStatus(result?.code || 200),
      headers: corsHeaders,
    });
  }
}

export const runtime = "nodejs";
