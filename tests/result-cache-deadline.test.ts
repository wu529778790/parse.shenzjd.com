// @ts-nocheck
/**
 * B站缓存命中按直链自带的签发截止时间（deadline）判失效（2026-12-26）。
 *
 * 此前对 B站命中一律发 HEAD，而从本服务出口对 bilivideo 的 HEAD 基本都超时：
 * 2026-12 线上 15 次命中里 10 次白等满 1.2s 预算，过期与否也探测不出来。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resultStale, _resetForTests } from "@/lib/result-cache";

const biliUrl = (deadlineSec) =>
  `https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/08/06/a.m4s?e=ig8e&deadline=${deadlineSec}&oi=1&upsig=abc`;

describe("result-cache：B站直链按 deadline 判失效", () => {
  const originalFetch = global.fetch;
  let fetchMock;

  beforeEach(() => {
    _resetForTests();
    fetchMock = vi.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("未过期：直接判有效，不发 HEAD", async () => {
    const later = Math.floor(Date.now() / 1000) + 2 * 3600;
    const result = { code: 200, data: { url: biliUrl(later) } };
    expect(await resultStale(result)).toBe(false);
    expect(await resultStale(result)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("已过期或距截止不足 5 分钟：直接判失效，不发 HEAD", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    expect(await resultStale({ code: 200, data: { url: biliUrl(nowSec - 60) } })).toBe(true);
    expect(await resultStale({ code: 200, data: { url: biliUrl(nowSec + 120) } })).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("分P首段同样按 deadline 判", async () => {
    const expired = Math.floor(Date.now() / 1000) - 1;
    expect(
      await resultStale({
        code: 200,
        data: { videos: [{ url: biliUrl(expired) }, { url: biliUrl(expired) }] },
      })
    ).toBe(true);
  });

  it("不带 deadline 的 B站链接退回探测（403 判失效）", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 403 }));
    const url = "https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/x.m4s?oi=1&upsig=abc";
    expect(await resultStale({ code: 200, data: { url } })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("非 B站链接即使带 deadline 参数也照常探测", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    const url = `https://cdn.example.com/v.mp4?deadline=${Math.floor(Date.now() / 1000) - 10}`;
    expect(await resultStale({ code: 200, data: { url } })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
