/**
 * Cookie 依赖平台的统一开关（单一数据源）。
 *
 * 这些平台的核心解析链路必须配置服务端登录凭证（Cookie），未配置时
 * 平台在统一入口 /api/parse 中被闸门拒绝，前端（首页平台列表、
 * sitemap、/platform/[key] 页、middleware 校验）也不展示——避免用户
 * 尝试后撞到明确的失败，也避免机房 IP 高频使用个人登录态触发账号风控。
 *
 * 放开方式：在 .env 配好对应变量后即可生效（无需改代码）；
 * 前端展示层另需把 config/video-platforms.ts 的 HIDDEN_PLATFORM_KEYS
 * 里对应 key 移除（前端是静态构建，读不到服务端 env）。
 *
 * Cookie 使用风险提示：配置后解析请求将以该账号登录态从服务器 IP 发起，
 * 强烈建议使用闲置小号，绝不要配置主力账号。
 */

export interface CookieRequirement {
  /** 平台显示名（错误提示用） */
  name: string;
  /** 必须全部配置才视为可用的环境变量 */
  envKeys: readonly string[];
  /** 缺失凭证时的用户文案说明 */
  reason: string;
}

export const COOKIE_REQUIRED_PLATFORMS: Record<string, CookieRequirement> = {
  finder: {
    name: "微信视频号",
    envKeys: ["YUANBAO_COOKIE"],
    reason: "媒体流受微信鉴权保护，匿名无法获取视频/图集",
  },
  pinduoduo: {
    name: "拼多多",
    envKeys: ["PINDUODUO_COOKIE"],
    reason: "多多视频接口需要登录态与设备指纹验签",
  },
};

/**
 * 平台闸门：cookie 依赖平台且对应 env 未全部配置时返回错误响应体；
 * 其余平台（含配置齐全的依赖平台）返回 null 放行。
 */
export function getCookieGateError(
  platform: string,
  env: Record<string, string | undefined> = process.env
): { code: number; msg: string } | null {
  const requirement = COOKIE_REQUIRED_PLATFORMS[platform];
  if (!requirement) return null;
  const satisfied = requirement.envKeys.every((key) => Boolean(env?.[key]));
  if (satisfied) return null;
  return {
    code: 400,
    msg: `${requirement.name}平台暂未开放解析（${requirement.reason}）`,
  };
}
