// @ts-nocheck
/**
 * 统一解析入口的确定性失败负缓存（2026-12-26）。
 *
 * 抖音「服务端过滤了该内容」与「直链已失效」重试也不会变，但每次都要把整条兜底链
 * 走完（线上 10–21 秒），同一位用户会连试 3–4 次。命中后直接返回上次结论。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { parserMock, verifyMock } = vi.hoisted(() => ({
  parserMock: vi.fn(),
  verifyMock: vi.fn(),
}));
vi.mock("@/lib/platformRoutes", () => ({
  getPlatformParser: vi.fn(async () => parserMock),
}));
vi.mock("@/lib/verifyUrl", () => ({
  verifyDirectUrl: verifyMock,
  refererForDirectUrl: () => "",
}));

import { GET } from "@/app/api/parse/route.js";
import { _resetNegativeCacheForTests } from "@/lib/negative-cache";

const FILTERED = {
  code: 400,
  msg: "解析失败：抖音服务端过滤了该内容（empty_user），视频可能已删除或为隐私内容",
};
const TRANSIENT = { code: 400, msg: "解析失败：抖音页面结构变化，请稍后重试" };
const shareUrl = "https://v.douyin.com/WomcyTwwJC4/";

function parse(url = shareUrl) {
  return GET(
    new Request(`http://127.0.0.1/api/parse?url=${encodeURIComponent(url)}`, {
      headers: { "x-forwarded-for": "203.0.113.52" },
    })
  );
}

describe("parse route：确定性失败的短期负缓存", () => {
  beforeEach(() => {
    _resetNegativeCacheForTests();
    parserMock.mockReset();
    verifyMock.mockReset();
    verifyMock.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("抖音「服务端过滤」：第二次解析不再调用解析器，结论一致", async () => {
    parserMock.mockResolvedValue(FILTERED);

    const first = await (await parse()).json();
    const second = await (await parse()).json();

    expect(first.code).toBe(400);
    expect(second).toEqual(first);
    expect(parserMock).toHaveBeenCalledTimes(1);
  });

  it("瞬时失败不进负缓存：每次都重新解析", async () => {
    parserMock.mockResolvedValue(TRANSIENT);

    await (await parse()).json();
    await (await parse()).json();

    expect(parserMock).toHaveBeenCalledTimes(2);
  });

  it("直链探测确认失效（201）：同样负缓存，文案不再引导重试", async () => {
    parserMock.mockResolvedValue({
      code: 200,
      msg: "解析成功",
      data: { url: "https://aweme.snssdk.com/aweme/v1/play/?video_id=v0200fg10000abc" },
    });
    verifyMock.mockResolvedValue({ ok: false, status: 404 });

    const first = await (await parse()).json();
    const second = await (await parse()).json();

    expect(first.code).toBe(201);
    expect(first.msg).toContain("视频直链已失效");
    expect(first.msg).not.toContain("请稍后重试");
    expect(second.code).toBe(201);
    expect(parserMock).toHaveBeenCalledTimes(1);
    expect(verifyMock).toHaveBeenCalledTimes(1);
  });

  it("负缓存按链接隔离：不同链接互不影响", async () => {
    parserMock.mockResolvedValue(FILTERED);
    await (await parse("https://v.douyin.com/aaaaaaaaaa/")).json();

    parserMock.mockResolvedValue({ code: 200, msg: "解析成功", data: { url: "https://cdn.example.com/v.mp4" } });
    const other = await (await parse("https://v.douyin.com/bbbbbbbbbb/")).json();

    expect(other.code).toBe(200);
    expect(parserMock).toHaveBeenCalledTimes(2);
  });

  it("命中负缓存返回的是副本，不与缓存条目共享引用", async () => {
    parserMock.mockResolvedValue(FILTERED);
    const first = await (await parse()).json();
    first.msg = "被调用方改写";
    const second = await (await parse()).json();
    expect(second.msg).toBe(FILTERED.msg);
  });
});
