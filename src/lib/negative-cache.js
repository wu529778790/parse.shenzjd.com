/**
 * 统一解析入口的「确定性失败」短期负缓存。
 *
 * 抖音「服务端过滤了该内容」（私密 / 删除 / 风控过滤）与「直链已失效」是重试也不会
 * 变的结果，但每次都要把整条兜底链走完（2026-12 线上 10–21 秒），而同一位用户会
 * 连试 3–4 次。命中后直接返回同一结果。
 *
 * - 只收确定性失败两类；瞬时反爬 / 网络类失败不进（会放大错误）；
 * - TTL 刻意取短：内容恢复可见后很快能重新解析；
 * - 在 api-middleware 的认证之后才被查到（统一入口先过认证再调解析器），未认证不消费；
 * - 与 result-cache 的 24h 共享缓存相互独立（那里只存成功结果与「已删除」）。
 */

const NEG_CACHE_TTL_MS = 5 * 60 * 1000;
const NEG_CACHE_MAX = 500;
const negativeCache = new Map(); // url → { result, expiresAt }（Map 顺序 = 最近写入序）

/** 是否为「重试也不会变」的失败 */
export function isDeterministicFailure(result) {
  if (!result || result.code === 200) return false;
  // 201 = 解析出结果但直链探测确认 404/410（见 parse/route.js 的直链有效性验证）
  if (result.code === 201) return true;
  return /抖音服务端过滤/.test(String(result.msg || ""));
}

function cloneResult(result) {
  return typeof structuredClone === "function"
    ? structuredClone(result)
    : JSON.parse(JSON.stringify(result));
}

/** 命中返回结果的副本；未命中/已过期返回 null */
export function getNegativeCache(url) {
  const entry = negativeCache.get(url);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    negativeCache.delete(url);
    return null;
  }
  return cloneResult(entry.result);
}

export function putNegativeCache(url, result) {
  if (negativeCache.size >= NEG_CACHE_MAX) {
    let removed = 0;
    for (const key of negativeCache.keys()) {
      negativeCache.delete(key);
      if (++removed >= Math.ceil(NEG_CACHE_MAX / 8)) break;
    }
  }
  negativeCache.delete(url);
  negativeCache.set(url, {
    result: cloneResult(result),
    expiresAt: Date.now() + NEG_CACHE_TTL_MS,
  });
}

/** 测试辅助：清空负缓存 */
export function _resetNegativeCacheForTests() {
  negativeCache.clear();
}
