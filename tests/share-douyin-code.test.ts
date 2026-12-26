// @ts-nocheck
/**
 * 抖音分享文案里紧跟短链的口令数字码不应被吃进链接（2026-12-26）。
 *
 * 线上 2026-12-22：同一位用户连试 5 次，前端取到的是
 * https://v.douyin.com/ogKMimr8mFo/7.66 ，服务端据此请求短链得到 404，
 * 全部报「无法解析视频 ID」。表单实际用的是 extractUrlFromText（别名 extractUrl）。
 */
import { describe, expect, it } from "vitest";
import {
  detectPlatform,
  extractUrl,
  extractUrlFromText,
  normalizeDouyinShortLink,
} from "@/utils/share";

const GLUED = "https://v.douyin.com/ogKMimr8mFo/7.66";
const CLEAN = "https://v.douyin.com/ogKMimr8mFo/";

describe("抖音短链口令码粘连", () => {
  it("normalizeDouyinShortLink：截到首段路径", () => {
    expect(normalizeDouyinShortLink(GLUED)).toBe(CLEAN);
    expect(normalizeDouyinShortLink(CLEAN)).toBe(CLEAN);
    expect(normalizeDouyinShortLink("https://v.douyin.com/ogKMimr8mFo")).toBe(
      "https://v.douyin.com/ogKMimr8mFo"
    );
    expect(normalizeDouyinShortLink("HTTPS://V.DOUYIN.COM/AbC_12-x/9.99")).toBe(
      "HTTPS://V.DOUYIN.COM/AbC_12-x/"
    );
  });

  it("normalizeDouyinShortLink：非短链原样返回", () => {
    const others = [
      "https://www.douyin.com/video/7108525641707932942",
      "https://v.kuaishou.com/KrDydyJ5/3.3",
      "https://www.iesdouyin.com/share/video/123/456",
      "https://v.douyin.com/",
      "",
    ];
    for (const u of others) expect(normalizeDouyinShortLink(u)).toBe(u);
  });

  it.each([["extractUrl", extractUrl], ["extractUrlFromText", extractUrlFromText]])(
    "%s：口令码与短链之间没有空格时也能取到合法短链",
    (_name, fn) => {
      // 「7.66」是分享文案里跟在链接后的数字码，这里模拟它紧贴链接的复制结果
      expect(fn(`${GLUED} 复制此链接，打开Dou音搜索，直接观看视频！`)).toBe(CLEAN);
      // 正常有空格分隔的分享文案不受影响
      expect(fn(`7.66 复制打开抖音 https://v.douyin.com/ogKMimr8mFo/ 7.66 b@A.gO`)).toBe(CLEAN);
    }
  );

  it("其他平台的链接不会被误截", () => {
    const text = "看看这个 https://www.douyin.com/video/7108525641707932942?t=1 很好看";
    expect(extractUrlFromText(text)).toBe(
      "https://www.douyin.com/video/7108525641707932942?t=1"
    );
  });

  it("粘连的短链仍能识别为抖音", () => {
    expect(detectPlatform(`${GLUED} 复制打开抖音`)).toBe("douyin");
  });
});
