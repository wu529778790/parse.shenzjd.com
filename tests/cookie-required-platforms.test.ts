import { afterEach, describe, expect, it } from "vitest";
import { getCookieGateError, COOKIE_REQUIRED_PLATFORMS } from "@/lib/cookieRequiredPlatforms";
import {
  ENABLED_VIDEO_PLATFORMS,
  HIDDEN_PLATFORM_KEYS,
  VIDEO_PLATFORMS,
} from "@/config/video-platforms";

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
});

describe("Cookie 依赖平台闸门（lib/cookieRequiredPlatforms）", () => {
  it("非依赖平台（抖音/知乎/豆包等）永远放行", () => {
    for (const platform of ["douyin", "zhihu", "doubao", "kuaishou", "weixinmp"]) {
      expect(getCookieGateError(platform, {})).toBeNull();
    }
  });

  it("finder 未配置 YUANBAO_COOKIE → 拒绝；配置后放行", () => {
    const denied = getCookieGateError("finder", {});
    expect(denied?.code).toBe(400);
    expect(denied?.msg).toContain("微信视频号");
    expect(denied?.msg).toContain("暂未开放");

    expect(getCookieGateError("finder", { YUANBAO_COOKIE: "hy_user=u" })).toBeNull();
  });

  it("pinduoduo 未配置 PINDUODUO_COOKIE → 拒绝；配置后放行", () => {
    expect(getCookieGateError("pinduoduo", {})).not.toBeNull();
    expect(
      getCookieGateError("pinduoduo", { PINDUODUO_COOKIE: "api_uid=x" })
    ).toBeNull();
  });

  it("多 envKey 平台必须全部配置才放行", () => {
    const fake = { name: "测试", envKeys: ["A_COOKIE", "B_COOKIE"], reason: "x" };
    const saved = COOKIE_REQUIRED_PLATFORMS["__test__"];
    COOKIE_REQUIRED_PLATFORMS["__test__"] = fake;
    try {
      expect(getCookieGateError("__test__", { A_COOKIE: "1" })).not.toBeNull();
      expect(
        getCookieGateError("__test__", { A_COOKIE: "1", B_COOKIE: "2" })
      ).toBeNull();
    } finally {
      if (saved) COOKIE_REQUIRED_PLATFORMS["__test__"] = saved;
      else delete COOKIE_REQUIRED_PLATFORMS["__test__"];
    }
  });

  it("缺省 env 参数时读取 process.env", () => {
    process.env.YUANBAO_COOKIE = "x";
    expect(getCookieGateError("finder")).toBeNull();
    delete process.env.YUANBAO_COOKIE;
    expect(getCookieGateError("finder")).not.toBeNull();
  });
});

describe("前端隐藏层（config/video-platforms）", () => {
  it("ENABLED_VIDEO_PLATFORMS 不含 finder/pinduoduo，其余平台保留", () => {
    expect(ENABLED_VIDEO_PLATFORMS.finder).toBeUndefined();
    expect(ENABLED_VIDEO_PLATFORMS.pinduoduo).toBeUndefined();
    // 保留平台抽查：既有老平台也有免 Cookie 的新平台
    for (const key of ["douyin", "weixinmp", "zhihu", "doubao", "qqmusic", "fanqie"]) {
      expect(ENABLED_VIDEO_PLATFORMS[key as keyof typeof ENABLED_VIDEO_PLATFORMS]).toBeDefined();
    }
    expect(Object.keys(ENABLED_VIDEO_PLATFORMS).length).toBe(
      Object.keys(VIDEO_PLATFORMS).length - HIDDEN_PLATFORM_KEYS.length
    );
  });
});
