import { afterEach, describe, expect, it, vi } from "vitest";
import xianyu, {
  detectItemId,
  extractShortLinkTarget,
  cleanImageUrl,
  mtopSign,
  readMtopToken,
  extractSellerNick,
  findVideoUrl,
} from "@/lib/parsers/xianyu";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function htmlResponse(body, url = "") {
  const res = new Response(body, { status: 200 });
  if (url) Object.defineProperty(res, "url", { value: url });
  return res;
}

function apiResponse(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function tokenResponse() {
  return new Response("{}", {
    status: 200,
    headers: { "set-cookie": "_m_h5_tk=abc123def_1700000000; Path=/" },
  });
}

describe("xianyu 纯函数", () => {
  it("detectItemId 支持 itemId / item_id / id", () => {
    expect(detectItemId("https://www.goofish.com/item?itemId=834469366646")).toEqual({
      itemId: "834469366646",
      price: "",
    });
    expect(
      detectItemId("https://h5.m.goofish.com/item?id=123&price=99.9")
    ).toEqual({ itemId: "123", price: "99.9" });
    expect(detectItemId("https://item.taobao.com/item.htm?id=456")).toEqual({
      itemId: "456",
      price: "",
    });
    expect(detectItemId("https://e.tb.cn/h.xxx")).toBeNull();
  });

  it("extractShortLinkTarget 提取内联跳转地址", () => {
    const html = `<script>var url = 'https://www.goofish.com/item?id=888&price=12';</script>`;
    expect(extractShortLinkTarget(html)).toBe("https://www.goofish.com/item?id=888&price=12");
    expect(extractShortLinkTarget("<html></html>")).toBeNull();
  });

  it("cleanImageUrl 补协议并去掉裁剪后缀", () => {
    expect(cleanImageUrl("//img.alicdn.com/imgextra/abc_400x400q90.jpg")).toBe(
      "https://img.alicdn.com/imgextra/abc"
    );
    expect(cleanImageUrl("http://img.alicdn.com/a.png")).toBe("https://img.alicdn.com/a.png");
    expect(cleanImageUrl("")).toBe("");
  });

  it("mtopSign 为 md5(token&t&appKey&data)", () => {
    expect(mtopSign("tok", "123", "12574478", "{}")).toBe(
      "b6fefe8987edaf708446c796d6088f71"
    );
  });

  it("readMtopToken 从 Set-Cookie 读取令牌", () => {
    expect(readMtopToken(tokenResponse())).toBe("abc123def_1700000000");
    expect(readMtopToken(new Response("{}"))).toBe("");
  });

  it("extractSellerNick 优先未脱敏昵称，含星号回退 sellerDO", () => {
    const data = {
      flowData: { floating: { components: [{ data: { nick: "小*鱼" } }] } },
      sellerDO: { nick: "真实昵称" },
    };
    expect(extractSellerNick(data)).toBe("真实昵称");
    expect(
      extractSellerNick({
        flowData: { floating: { components: [{ data: { userNick: "卖家甲" } }] } },
      })
    ).toBe("卖家甲");
    expect(extractSellerNick({})).toBe("");
  });

  it("findVideoUrl 递归查找视频直链", () => {
    const data = {
      a: { list: [{ video_url: "https://v/x.mp4" }] },
      mainVideoUrl: "https://v/main.mp4",
    };
    expect(findVideoUrl(data)).toBe("https://v/x.mp4");
    expect(findVideoUrl({ foo: 1 })).toBe("");
  });
});

describe("xianyu 解析器", () => {
  it("短链 → MTOP 握手签名 → 图集解析成功（含卖家昵称与视频）", async () => {
    const itemData = {
      title: "九成新键盘",
      description: "自用一年，无磕碰",
      reservePrice: "129",
      imageInfos: [
        { url: "//img.alicdn.com/imgextra/1_800x800q90.jpg" },
        { url: "https://img.alicdn.com/imgextra/2.jpg" },
      ],
      absoluteMajorPicture: "//img.alicdn.com/imgextra/1.jpg",
    };
    global.fetch = vi
      .fn()
      // 短链跳转页（内联 var url）
      .mockResolvedValueOnce(
        htmlResponse(
          `<script>var url = 'https://www.goofish.com/item?itemId=834469366646';</script>`
        )
      )
      // item.info 握手
      .mockResolvedValueOnce(tokenResponse())
      // item.info 签名请求
      .mockResolvedValueOnce(apiResponse({ ret: ["SUCCESS::ok"], data: itemData }))
      // awesome.detail 握手
      .mockResolvedValueOnce(tokenResponse())
      // awesome.detail 签名请求
      .mockResolvedValueOnce(
        apiResponse({
          data: {
            sellerDO: { nick: "闲鱼卖家" },
            video: "https://v.goofish.com/x.mp4",
          },
        })
      );

    const result = await xianyu("https://e.tb.cn/h.87fj9SNrqHW8kfC?tk=abc");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("video");
    expect(result.data.title).toBe("九成新键盘");
    expect(result.data.desc).toBe("自用一年，无磕碰");
    expect(result.data.author).toBe("闲鱼卖家");
    expect(result.data.cover).toBe("https://img.alicdn.com/imgextra/1.jpg");
    expect(result.data.url).toBe("https://v.goofish.com/x.mp4");
    expect(result.data.images).toEqual([
      "https://img.alicdn.com/imgextra/1",
      "https://img.alicdn.com/imgextra/2.jpg",
    ]);
    // 首次签名请求带握手 Cookie
    const signedCall = global.fetch.mock.calls[2][0];
    expect(signedCall).toContain("mtop.taobao.idle.item.info");
  });

  it("goofish 长链直取 itemId → 纯图集商品", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        apiResponse({
          ret: ["SUCCESS::ok"],
          data: {
            title: "闲置连衣裙",
            reservePrice: "59",
            imageInfos: [{ url: "https://img.alicdn.com/a.jpg" }],
          },
        })
      )
      // awesome.detail 补充接口受风控 → 静默跳过
      .mockRejectedValue(new Error("waf"));

    const result = await xianyu("https://www.goofish.com/item?itemId=834469366646");

    expect(result.code).toBe(200);
    expect(result.data.type).toBe("image");
    expect(result.data.url).toBe("https://img.alicdn.com/a.jpg");
    expect(result.data.author).toBe("");
  });

  it("宝贝已删除 → 404", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        apiResponse({ ret: ["FAIL_BIZ_ITEM_DEL_NOT_FOUND::该宝贝不存在"] })
      );

    const result = await xianyu("https://www.goofish.com/item?itemId=1");
    expect(result.code).toBe(404);
    expect(result.msg).toContain("删除");
  });

  it("触发霸下风控 → 403 提示配置 Cookie", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(apiResponse({ ret: ["RGV587_ERROR::哎呦喂"] }));

    const result = await xianyu("https://www.goofish.com/item?itemId=1");
    expect(result.code).toBe(403);
    expect(result.msg).toContain("Cookie");
  });

  it("无法提取商品 ID → 400", async () => {
    global.fetch = vi.fn().mockResolvedValue(htmlResponse("<html></html>"));
    const result = await xianyu("https://e.tb.cn/h.unknown");
    expect(result.code).toBe(400);
  });

  it("非 http 链接 → 400", async () => {
    const result = await xianyu("不是链接");
    expect(result.code).toBe(400);
  });
});
