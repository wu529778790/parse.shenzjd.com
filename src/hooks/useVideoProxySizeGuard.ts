"use client";
import { useEffect, useState } from "react";
import {
  buildVideoProxyUrl,
  needsVideoProxy,
  probeVideoProxySize,
} from "@/utils/videoProxy";

type Probe = { tooLarge: boolean; message?: string };

/**
 * 代理体积探测 hook：服务端不代理超过上限（默认 100MB）的视频，与其让用户点开一个
 * 报错的播放器、或下载出一个 JSON，不如超限时直接把播放/下载换成提示文案。
 *
 * 只对需要走代理的直链探测（小红书 / B站）；抖音默认直连，不探。
 * 非阻塞：探测期间按钮照常可点，拿到 413 才切换成提示——B站走国内节点时首字节
 * 可能要 8s 以上，不能让按钮跟着等。超时 / 网络错误视为未知，不拦截也不缓存。
 *
 * 结果按直链记在模块级 Map：sessionStorage 缓存的解析结果重渲染、多分P 共用同一
 * 文件时不再重复打代理（本页生命周期内有效）。
 */
const probeCache = new Map<string, Probe>();

const toMessage = (probe?: Probe) =>
  probe?.tooLarge ? probe.message ?? null : null;

export function useVideoProxySizeGuard(url: string): string | null {
  const [tooLarge, setTooLarge] = useState<string | null>(() =>
    toMessage(needsVideoProxy(url) ? probeCache.get(url) : undefined)
  );

  useEffect(() => {
    if (!needsVideoProxy(url)) {
      setTooLarge(null);
      return;
    }
    const hit = probeCache.get(url);
    if (hit) {
      setTooLarge(toMessage(hit));
      return;
    }
    let cancelled = false;
    probeVideoProxySize(buildVideoProxyUrl(url))
      .then((probe) => {
        if (!probe) return;
        probeCache.set(url, probe);
        if (!cancelled) setTooLarge(toMessage(probe));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [url]);

  return tooLarge;
}
