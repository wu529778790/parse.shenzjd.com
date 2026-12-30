// @ts-nocheck
/**
 * B站直链视频代理的快速回退与中继重试（2026-12-30）。
 *
 * 线上 09:24~09:33 同一视频 6 次重试全失败：playurl 由新加坡出口签发，
 * host 归一化到国内 mirrorhw 后新加坡直连被 302 到第三方 PCDN 节点
 * （zz12.yirujs.com），海外出口连不上该节点挂满 30s 首字节超时，用户早已
 * 断开（499），回退中继再等 25s 才 504，累计 55s 才报错。
 * 实测：新加坡直连 mirrorhw→302 超时；广州中继跟随同一 302 仅 0.14s、206。
 * 改为直连 8s 快速失败 + 禁止跟随 3xx + 中继 12s×2 次尝试，直接从国内出口取流。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/video-proxy/route.js";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

const BILI_URL =
  "https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/31/88/a.mp4?upsig=abc&uparams=e";
const origEnv = {
  relayUrl: process.env.BILIBILI_RELAY_URL,
  relayToken: process.env.BILIBILI_RELAY_TOKEN,
};

function makeReq(target = BILI_URL) {
  return new Request(
    "http://localhost/api/video-proxy?url=" + encodeURIComponent(target),
    { headers: { "x-forwarded-for": "203.0.113.42" } }
  );
}

function relayTimeout() {
  return new Response("relay timeout", {
    status: 504,
    headers: { "x-relay-error": "timeout" },
  });
}

function relayOk() {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "video/mp4" } }
  );
}

describe("video-proxy：B站直连快速回退与中继重试", () => {
  let fetchMock;
  let relayCalls;
  let relayResponses;

  beforeEach(() => {
    vi.useFakeTimers();
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    process.env.BILIBILI_RELAY_URL = "http://relay.example.com";
    process.env.BILIBILI_RELAY_TOKEN = "test-token";
    relayCalls = 0;
    relayResponses = [relayOk()];
    fetchMock = vi.fn((url, init) => {
      if (String(url).includes("relay.example.com")) {
        const next = relayResponses[relayCalls++] || relayOk();
        return Promise.resolve(next);
      }
      // 直连挂起直到首字节超时 abort 触发
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal.reason),
          { once: true }
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (origEnv.relayUrl === undefined) delete process.env.BILIBILI_RELAY_URL;
    else process.env.BILIBILI_RELAY_URL = origEnv.relayUrl;
    if (origEnv.relayToken === undefined) delete process.env.BILIBILI_RELAY_TOKEN;
    else process.env.BILIBILI_RELAY_TOKEN = origEnv.relayToken;
  });

  it("直连 8s 首字节超时后立即回退中继（不再等 30s）", async () => {
    const p = GET(makeReq());
    await vi.advanceTimersByTimeAsync(7_999);
    expect(fetchMock.mock.calls).toHaveLength(1);
    expect(relayCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(2);
    const res = await p;
    expect(res.status).toBe(200);
    expect(relayCalls).toBe(1);
    expect(await res.text()).toBe("\u0001\u0002\u0003");
  });

  it("中继首次 504 timeout 后重试一次成功", async () => {
    relayResponses = [relayTimeout(), relayOk()];
    const p = GET(makeReq());
    await vi.advanceTimersByTimeAsync(8_002);
    expect(relayCalls).toBe(1);
    // 300ms 退避后重试一次成功
    await vi.advanceTimersByTimeAsync(300);
    const res = await p;
    expect(relayCalls).toBe(2);
    expect(res.status).toBe(200);
  });

  it("中继两次都超时：只尝试 2 次并返回 504", async () => {
    relayResponses = [relayTimeout(), relayTimeout()];
    const p = GET(makeReq());
    // 8s 直连 + 12s 中继×2 + 300ms 退避
    await vi.advanceTimersByTimeAsync(32_600);
    const res = await p;
    expect(res.status).toBe(504);
    expect(relayCalls).toBe(2);
  });

  it("直连 302 不跟随第三方 PCDN，立即回退中继流式取流", async () => {
    fetchMock.mockImplementation((url, init) => {
      if (String(url).includes("relay.example.com")) {
        return Promise.resolve(relayResponses[relayCalls++] || relayOk());
      }
      return Promise.resolve(
        new Response("<html>302</html>", {
          status: 302,
          headers: { location: "https://zz12.yirujs.com/upgcxcode/a.mp4" },
        })
      );
    });

    const res = await GET(makeReq());
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
    expect(relayCalls).toBe(1);
    expect(res.status).toBe(200);
  });
});
