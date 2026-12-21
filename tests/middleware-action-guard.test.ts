// @ts-nocheck
/**
 * middleware 单测：
 * 1. 带 Next-Action 头的请求（扫描器伪造，应用无 Server Actions）一律 403 短路；
 * 2. 非 /api/ 路径的 POST 请求 405 短路（防止无头 POST / 穿透触发 Failed to find Server Action）；
 * 3. 未知 /platform/<key> 直接 404 短路（防止 Next 15 dynamicParams=false 刷 NoFallbackError 堆栈）。
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";

function makeReq(path, init = {}) {
  return new NextRequest(`https://parse.shenzjd.com${path}`, init);
}

describe("middleware 扫描探测与未知平台短路", () => {
  it("携带 Next-Action 头 → 403 空响应", () => {
    const res = middleware(
      makeReq("/", { headers: { "Next-Action": "7f9c2d5e" } })
    );
    expect(res.status).toBe(403);
  });

  it("普通 GET 请求放行", () => {
    const res = middleware(makeReq("/", { method: "GET" }));
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(404);
    expect(res.status).not.toBe(405);
  });

  it("非 /api/ 路径的 POST（如 POST / 探测 Server Action）→ 405 短路", () => {
    expect(middleware(makeReq("/", { method: "POST" })).status).toBe(405);
    expect(middleware(makeReq("/platform/douyin", { method: "POST" })).status).toBe(
      405
    );
  });

  it("/api/ 路径的 POST 放行", () => {
    const res = middleware(
      makeReq("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(405);
  });

  it("合法 /platform/<key> 放行，未知 key 直接 404 短路", () => {
    const ok = middleware(makeReq("/platform/douyin", { method: "GET" }));
    expect(ok.status).toBe(200);

    const unknown1 = middleware(
      makeReq("/platform/xiaohongshu", { method: "GET" })
    );
    expect(unknown1.status).toBe(404);

    const unknown2 = middleware(
      makeReq("/platform/douyin%5C", { method: "GET" })
    );
    expect(unknown2.status).toBe(404);
  });
});
