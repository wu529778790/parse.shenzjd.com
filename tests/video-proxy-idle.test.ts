// @ts-nocheck
/**
 * video-proxy 传输阶段的空闲超时（2026-12-26）。
 *
 * 线上 5 天打了 118 条「上游流空闲超时」，复盘发现两类问题：
 * 1. 客户端中途断开时只中止了上游、没撤空闲定时器，30 秒后定时器照常触发，
 *    打出一条与事实不符的 warn——绝大多数都是这种滞后误报；
 * 2. 即使到点，也没区分「上游不给数据」与「下游不来取」（浏览器缓冲读满/暂停播放）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/video-proxy/route.js";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

function makeReq(target, init = {}) {
  return new Request(
    "http://localhost/api/video-proxy?url=" + encodeURIComponent(target),
    { headers: { "x-forwarded-for": "203.0.113.42" }, ...init }
  );
}

/**
 * 上游流：依次产出给定分片，之后保持打开（或关闭）。
 * 模拟 undici 的行为：fetch 的 signal 被中止时，响应体流以 abort 原因报错
 *（否则中止上游后下游的读取会永远挂着，测不出真实效果）。
 */
function upstreamStream(chunks, { close = false, signal } = {}) {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new Uint8Array(c));
      if (close) controller.close();
      signal?.addEventListener(
        "abort",
        () => controller.error(signal.reason),
        { once: true }
      );
    },
  });
}
const respond = (stream) =>
  new Response(stream, {
    status: 200,
    headers: { "content-type": "video/mp4" },
  });

/** 把流管线里的微任务跑完（不依赖定时器） */
const drain = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

describe("video-proxy：传输阶段的空闲超时", () => {
  let fetchMock;
  let warn;

  beforeEach(() => {
    vi.useFakeTimers();
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock = vi.fn(async (_url, init) =>
      respond(upstreamStream([[1, 2, 3], [4, 5, 6]], { signal: init?.signal }))
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const idleWarns = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("上游流空闲超时"));

  it("客户端中途断开后，空闲定时器一并撤销，不再补打「上游流空闲超时」", async () => {
    const ac = new AbortController();
    const res = await GET(
      makeReq("https://cdn.example.com/v.mp4", { signal: ac.signal })
    );
    const reader = res.body.getReader();
    await reader.read(); // 读走第一个分片，此时空闲定时器已被重置
    ac.abort(); // 客户端断开（seek / 关页面）

    await vi.advanceTimersByTimeAsync(120_000);

    expect(idleWarns()).toHaveLength(0);
    const upstreamSignal = fetchMock.mock.calls[0][1].signal;
    expect(upstreamSignal.aborted).toBe(true);
    expect(upstreamSignal.reason?.message).toBe("client aborted");
  });

  it("客户端停止读取（预读缓冲满 / 暂停播放）：静默释放上游，不记 warn", async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      respond(upstreamStream([[1, 2, 3], [4, 5, 6], [7, 8, 9]], { signal: init?.signal }))
    );
    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));
    const reader = res.body.getReader();
    await reader.read(); // 只读第一个分片，第二个分片入队后不再读取
    await drain();

    await vi.advanceTimersByTimeAsync(31_000);

    expect(idleWarns()).toHaveLength(0);
    const upstreamSignal = fetchMock.mock.calls[0][1].signal;
    expect(upstreamSignal.aborted).toBe(true);
    expect(upstreamSignal.reason?.name).toBe("AbortError");
    expect(upstreamSignal.reason?.message).toBe("client backpressure");
    await reader.cancel().catch(() => {});
  });

  it("下游在等数据而上游停滞：记一条 warn 并中止上游", async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      respond(upstreamStream([[1, 2, 3]], { signal: init?.signal }))
    );
    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));
    const reader = res.body.getReader();
    await reader.read(); // 唯一的分片已读走
    const pending = reader.read(); // 下游在等下一个分片
    pending.catch(() => {});
    await drain();

    await vi.advanceTimersByTimeAsync(31_000);

    const warns = idleWarns();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("cdn.example.com");
    const upstreamSignal = fetchMock.mock.calls[0][1].signal;
    expect(upstreamSignal.reason?.name).toBe("AbortError");
    expect(upstreamSignal.reason?.message).toBe("upstream idle timeout");
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("正常传输完成的请求不会触发空闲超时", async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      respond(upstreamStream([[1, 2, 3], [4, 5, 6]], { close: true, signal: init?.signal }))
    );
    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));
    const bytes = await res.arrayBuffer();
    expect(bytes.byteLength).toBe(6);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(idleWarns()).toHaveLength(0);
  });

  it("限频纵深防御：同一来源 10 秒内第 61 次 Range 请求起 429", async () => {
    vi.useRealTimers(); // 多次真实 GET，避免假定时器干扰流内部时序
    // 独立来源 IP：限频器是模块级的，前面用例的放行不应占这里的额度
    const ip = "192.0.2.78";
    for (let i = 0; i < 60; i++) {
      const res = await GET(
        makeReq("https://cdn.example.com/v.mp4", {
          headers: { "x-forwarded-for": ip, Range: `bytes=${i}-` },
        })
      );
      expect(res.status).toBe(200);
      await res.body.cancel().catch(() => {});
    }
    const res = await GET(
      makeReq("https://cdn.example.com/v.mp4", { headers: { "x-forwarded-for": ip } })
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });
});
