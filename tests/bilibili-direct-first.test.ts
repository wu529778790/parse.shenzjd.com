// @ts-nocheck
/**
 * B 站直连优先、风控回退中继、裸域支持与保留原始 CDN 节点测试（2026-12-30）。
 *
 * 背景：广州中继回传未压缩大 JSON 到新加坡仅 ~10 KB/s，1.35MB 的 /x/web-interface/view
 * 稳定触发 20s 超时（9 天 39 次 25s 预算失败）；而新加坡本机带 spi buvid3/buvid4 + WBI
 * 直连同一批大 BV 号 100% 200 且耗时 170–338ms。2026-12-30 实测原始海外节点取流
 * 5/5 206（0.19~0.43s），归一化到国内 mirrorhw 后 5/5 被 302 到海外不可达 PCDN，
 * 故不再做国内节点归一化，全链路直连无需国内中转站。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { biliFetchMock } = vi.hoisted(() => ({ biliFetchMock: vi.fn() }));

vi.mock("@/lib/bilibili-fetch", () => ({
  biliFetch: biliFetchMock,
  BILIBILI_USER_AGENT: "test-ua",
}));
vi.mock("@/lib/bilibili-cookie", () => ({
  getBiliAnonCookie: async () => "buvid3=TEST-infoc",
  saveBiliAnonCookie: async () => {},
  extractBilibiliAnonCookie: () => null,
  fetchAnonCookieFromSpi: async () => "buvid3=TEST-infoc",
}));
vi.mock("@/lib/bilibili-wbi", () => ({
  signWbiParams: async () => "bvid=BV1test&wts=1&w_rid=sig",
}));

import getBilibiliVideoInfo from "@/lib/parsers/bilibili";

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const VIEW_OK = {
  code: 0,
  data: {
    bvid: "BV1oJCQzYEZa",
    title: "测试视频",
    pic: "http://i0.hdslb.com/bfs/archive/cover.jpg",
    desc: "desc",
    owner: { name: "UP", face: "http://i0.hdslb.com/bfs/face/a.jpg" },
    pages: [{ cid: 12345, part: "P1", duration: 60 }],
  },
};

const PLAYURL_AKAM = {
  code: 0,
  data: {
    accept_description: ["1080P"],
    durl: [
      {
        url: "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/1.mp4?upsig=abc",
        backup_url: [
          "https://upos-sz-mirrorbd.bilivideo.com/upgcxcode/1.mp4?upsig=abc",
          "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1.mp4?upsig=abc",
        ],
      },
    ],
  },
};

const origRelay = process.env.BILIBILI_RELAY_URL;
const origProxy = process.env.BILIBILI_PROXY;

beforeEach(() => {
  biliFetchMock.mockReset();
  delete process.env.BILIBILI_RELAY_URL;
  delete process.env.BILIBILI_PROXY;
});

afterEach(() => {
  biliFetchMock.mockReset();
  if (origRelay === undefined) delete process.env.BILIBILI_RELAY_URL;
  else process.env.BILIBILI_RELAY_URL = origRelay;
  if (origProxy === undefined) delete process.env.BILIBILI_PROXY;
  else process.env.BILIBILI_PROXY = origProxy;
});

describe("bilibili 直连优先与镜像节点优化", () => {
  it("配置中继时，view 仍优先本机直连（biliDirect: true），正常即 1 次命中", async () => {
    process.env.BILIBILI_RELAY_URL = "http://123.207.66.24:9443";
    biliFetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes("/x/web-interface/view")) {
        expect(init?.biliDirect).toBe(true);
        return jsonRes(VIEW_OK);
      }
      return jsonRes(PLAYURL_AKAM);
    });

    const res = await getBilibiliVideoInfo("https://www.bilibili.com/video/BV1oJCQzYEZa");
    expect(res.code).toBe(1);
    expect(res.title).toBe("测试视频");
    // view 仅调用 1 次（没有先走慢中继）
    const viewCalls = biliFetchMock.mock.calls.filter(([u]) =>
      String(u).includes("/x/web-interface/view")
    );
    expect(viewCalls.length).toBe(1);
    expect(viewCalls[0][1]?.biliDirect).toBe(true);
  });

  it("view 直连遇 -412 风控时自动回退中继出口并成功", async () => {
    process.env.BILIBILI_RELAY_URL = "http://123.207.66.24:9443";
    let viewTry = 0;
    biliFetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes("/x/web-interface/view")) {
        viewTry++;
        if (init?.biliDirect) {
          return jsonRes({ code: -412, msg: "风控拦截" });
        }
        return jsonRes(VIEW_OK);
      }
      return jsonRes(PLAYURL_AKAM);
    });

    const res = await getBilibiliVideoInfo("https://www.bilibili.com/video/BV1oJCQzYEZa");
    expect(res.code).toBe(1);
    expect(viewTry).toBe(2);
    expect(biliFetchMock.mock.calls[0][1]?.biliDirect).toBe(true);
    expect(biliFetchMock.mock.calls[1][1]?.biliDirect).toBeUndefined();
  });

  it("支持裸域 bilibili.com/video/<bvid>，保留原始海外 CDN 节点不选国内 backup_url", async () => {
    biliFetchMock.mockImplementation(async (url) => {
      if (String(url).includes("/x/web-interface/view")) return jsonRes(VIEW_OK);
      return jsonRes(PLAYURL_AKAM);
    });

    const res = await getBilibiliVideoInfo("https://bilibili.com/video/BV1oJCQzYEZa/");
    expect(res.code).toBe(1);
    expect(res.data[0].video_url).toBe(
      "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/1.mp4?upsig=abc"
    );
  });
});
