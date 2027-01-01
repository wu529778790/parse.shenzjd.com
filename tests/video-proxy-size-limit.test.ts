// @ts-nocheck
/**
 * video-proxy 体积上限（2027-01-01）。
 *
 * 线上：单个用户经代理反复下载一个 >1GB 的 B站视频（4 次共 1.8GB），全部流量都要经
 * 新加坡源站进出。约定：完整文件超过上限（默认 100MB）一律不代理，解析结果照常给。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/video-proxy/route.js";
import { _resetLogThrottleForTests } from "@/lib/api-utils";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

const MB = 1024 * 1024;

function makeReq(target, ip = "203.0.113.42", init = {}) {
  return new Request(
    "http://localhost/api/video-proxy?url=" + encodeURIComponent(target),
    { headers: { "x-forwarded-for": ip }, ...init }
  );
}

/** 上游响应：给定分片依次产出后关闭；signal 中止时以 abort 原因报错（同 undici） */
function upstreamResponse(chunks, headers, signal) {
  const pull = vi.fn();
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new Uint8Array(c));
      controller.close();
      signal?.addEventListener(
        "abort",
        () => controller.error(signal.reason),
        { once: true }
      );
    },
    pull,
    cancel,
  });
  return { res: new Response(stream, { headers }), pull, cancel };
}

describe("video-proxy：体积上限", () => {
  let fetchMock;
  let warn;

  beforeEach(() => {
    _resetLogThrottleForTests();
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("VIDEO_PROXY_MAX_BYTES", "");
    fetchMock = vi.fn(
      async (_url, init) => upstreamResponse([[1, 2, 3]], { "content-type": "video/mp4" }, init?.signal).res
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const sizeWarns = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("超大视频"));

  it("默认上限 100MB：Content-Length 200MB 的完整响应直接 413，不读任何分片", async () => {
    const up = { contentLength: 200 * MB };
    let upstream;
    fetchMock.mockImplementation(async (_url, init) => {
      upstream = upstreamResponse(
        [new Array(1024).fill(1), new Array(1024).fill(2)],
        { "content-type": "video/mp4", "content-length": String(up.contentLength) },
        init?.signal
      );
      return upstream.res;
    });

    const res = await GET(makeReq("https://upos-sz-mirrorhw.bilivideo.com/a.mp4"));

    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.size).toBe(200 * MB);
    expect(body.limit).toBe(100 * MB);
    expect(body.error).toContain("200 MB");
    expect(body.error).toContain("100 MB");
    expect(upstream.pull).not.toHaveBeenCalled();
    expect(upstream.cancel).toHaveBeenCalled();
    expect(sizeWarns()).toHaveLength(1);
    expect(sizeWarns()[0]).toContain("mirrorhw.bilivideo.com");
  });

  it("Range 请求不能绕过：206 按 Content-Range 的总长判断", async () => {
    fetchMock.mockImplementation(
      async (_url, init) =>
        new Response(upstreamResponse([[1, 2, 3]], {}, init?.signal).res.body, {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "1048576",
            "content-range": `bytes 0-1048575/${1.1 * 1024 * MB}`,
          },
        })
    );

    const res = await GET(
      makeReq("https://upos-hz-mirrorakam.akamaized.net/b.mp4", "203.0.113.43", {
        headers: { Range: "bytes=0-1048575" },
      })
    );

    expect(res.status).toBe(413);
    expect((await res.json()).error).toContain("1.10 GB");
  });

  it("恰好等于上限的照常透传（含 Range 分片）", async () => {
    const length = 100 * MB;
    fetchMock.mockImplementation(async (_url, init) =>
      upstreamResponse(
        [[1, 2, 3], [4, 5, 6]],
        { "content-type": "video/mp4", "content-length": String(length) },
        init?.signal
      ).res
    );

    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(length));
    expect(new Uint8Array(await res.arrayBuffer())).toHaveLength(6);
    expect(sizeWarns()).toHaveLength(0);
  });

  it("上限可由 VIDEO_PROXY_MAX_BYTES 覆盖", async () => {
    vi.stubEnv("VIDEO_PROXY_MAX_BYTES", "1000");
    fetchMock.mockImplementation(async (_url, init) =>
      upstreamResponse(
        [[1, 2, 3]],
        { "content-type": "video/mp4", "content-length": "1001" },
        init?.signal
      ).res
    );
    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));
    expect(res.status).toBe(413);
    expect((await res.json()).limit).toBe(1000);
  });

  it("未声明长度的响应：传到上限处截断，下游以 AbortError 收场", async () => {
    vi.stubEnv("VIDEO_PROXY_MAX_BYTES", "1000");
    fetchMock.mockImplementation(async (_url, init) =>
      upstreamResponse(
        [new Array(400).fill(1), new Array(400).fill(2), new Array(400).fill(3)],
        { "content-type": "video/mp4" }, // 无 content-length
        init?.signal
      ).res
    );

    const res = await GET(makeReq("https://cdn.example.com/v.mp4"));
    expect(res.status).toBe(200);
    const reader = res.body.getReader();
    expect((await reader.read()).value).toHaveLength(400);
    expect((await reader.read()).value).toHaveLength(400);
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });

    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(sizeWarns()).toHaveLength(1);
    expect(sizeWarns()[0]).toContain("传输中被截断");
  });

  it("同一来源反复点超大视频：拒绝日志按来源合并，不逐条打印", async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      upstreamResponse(
        [[1, 2, 3]],
        { "content-type": "video/mp4", "content-length": String(500 * MB) },
        init?.signal
      ).res
    );
    for (let i = 0; i < 3; i++) {
      const res = await GET(makeReq("https://cdn.example.com/v.mp4", "198.51.100.7"));
      expect(res.status).toBe(413);
    }
    expect(sizeWarns()).toHaveLength(1);
  });
});
