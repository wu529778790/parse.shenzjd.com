/**
 * 星绘 AI（ButterflyAI，字节跳动豆包家族 AI 生图/生视频平台）解析
 * （纯函数模块，无 HTTP 边界）
 * 由 /api/xinghui 路由壳与统一入口 /api/parse 直接函数调用。
 *
 * 链路（参考 ucmao/media-parser 的逆向文档与 butterflyai_parser.py）：
 * 1. 链接形态：官方分享短链 https://www.butterflyai.cn/s/{code}/、
 *    社区长链 /share/record?share_code=...&share_id=...；
 * 2. 短链跟随 302 到落地页，从 query 提取 share_code/share_token 与
 *    share_id/share_record_id（短链自身不带参数，必须跟随重定向）；
 * 3. POST https://www.butterflyai.cn/butterfly/community/v1/share/record/get?aid=564650
 *    载荷 {share_record_id, from_h5: true, share_token,
 *    extra_params: {aid: "564650", app_name: "星绘"}}，免 Cookie 免登录态；
 * 4. 图集：share_record.rendering_images 与
 *    artwork.resource_list[].image_resource.rendering_images，
 *    优先 no_wm_download_url（无水印原画）> download_url > image_url；
 *    视频：share_record.rendering_video.video_url 与
 *    artwork.resource_list[].video_resource.rendering_videos[].video_url；
 * 5. 标题/Prompt/封面/作者头像来自 artwork、show_info、effect_list 与 creator。
 */

const BUTTERFLY_API_URL =
  "https://www.butterflyai.cn/butterfly/community/v1/share/record/get?aid=564650";
const AID = "564650";

const UA_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  Referer: "https://www.butterflyai.cn/",
  Accept: "application/json, text/plain, */*",
};

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);

/** 从 URL query 与 /s/{code} 路径中提取分享参数（短链返回 shortCode 待重定向展开） */
export function extractShareParams(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }
  const q = parsed.searchParams;
  const shareToken = q.get("share_code") || q.get("share_token") || "";
  const shareRecordId =
    q.get("share_id") || q.get("share_record_id") || "";
  const shortMatch = parsed.pathname.match(/\/s\/([a-zA-Z0-9_-]+)/);
  const shortCode = shortMatch ? shortMatch[1] : "";
  if (!shareToken && !shareRecordId && !shortCode) return null;
  return { shareToken, shareRecordId, shortCode };
}

/** 单个图片对象 → 无水印原画优先（no_wm_download_url > download_url > image_url） */
export function pickImageUrl(img) {
  if (typeof img === "string") return isHttpUrl(img) ? img : "";
  if (!img || typeof img !== "object") return "";
  return img.no_wm_download_url || img.download_url || img.image_url || "";
}

/** creator.avatar 为多档对象（large_url/image_url/middle_url）或字符串 */
export function pickAvatar(creator) {
  const avatar = creator?.avatar ?? creator?.avatar_url;
  if (typeof avatar === "string") return avatar;
  if (avatar && typeof avatar === "object") {
    return avatar.large_url || avatar.image_url || avatar.middle_url || "";
  }
  return "";
}

/**
 * 从 share_record 统一提取标题、描述、作者、封面、视频与图集。
 * 结构容错：字段可能整体缺失，rendering_images 与 resource_list 可能是任意形态。
 */
export function extractShareMedia(shareRecord) {
  const record = shareRecord && typeof shareRecord === "object" ? shareRecord : {};
  const artwork = record.artwork && typeof record.artwork === "object" ? record.artwork : {};
  const creator = record.creator && typeof record.creator === "object" ? record.creator : {};
  const renderingVideo =
    record.rendering_video && typeof record.rendering_video === "object"
      ? record.rendering_video
      : {};

  // 标题：artwork.title > show_info.effect_title > effect_list[0]
  let title = (artwork.title || record.show_info?.effect_title || "").trim();
  if (!title && Array.isArray(record.effect_list) && record.effect_list[0]) {
    const eff = record.effect_list[0];
    title = (eff?.name || eff?.show_info?.effect_title || "").trim();
  }

  const desc = (artwork.description || record.prompt || "").trim();

  // 视频：rendering_video > resource_list[].video_resource.rendering_videos
  let videoUrl = renderingVideo.video_url || renderingVideo.download_url || "";
  const resources = Array.isArray(artwork.resource_list) ? artwork.resource_list : [];
  if (!videoUrl) {
    for (const r of resources) {
      const videos = r?.video_resource?.rendering_videos;
      if (!Array.isArray(videos)) continue;
      for (const v of videos) {
        const u = v?.video_url || v?.download_url || "";
        if (isHttpUrl(u)) {
          videoUrl = u;
          break;
        }
      }
      if (videoUrl) break;
    }
  }

  // 图集：resource_list[].image_resource.rendering_images + share_record.rendering_images
  const images = [];
  const pushImage = (img) => {
    const u = pickImageUrl(img);
    if (isHttpUrl(u) && !images.includes(u)) images.push(u);
  };
  for (const r of resources) {
    for (const img of r?.image_resource?.rendering_images || []) pushImage(img);
  }
  for (const img of record.rendering_images || []) pushImage(img);

  const authorName = (creator.screen_name || creator.nickname || creator.name || "").trim();
  const cover = artwork.cover_image_url || artwork.cover_url || renderingVideo.cover_image_url || "";

  return { title, desc, authorName, avatar: pickAvatar(creator), cover, videoUrl, images };
}

async function xinghuiParse(shareUrl) {
  if (typeof shareUrl !== "string" || !isHttpUrl(shareUrl)) {
    return { code: 400, msg: "链接无效" };
  }

  // 短链 /s/{code}/ 不携带参数：跟随 302 展开后再取 share_code / share_id
  let params = extractShareParams(shareUrl);
  if (params && !params.shareToken && !params.shareRecordId && params.shortCode) {
    try {
      const res = await fetch(shareUrl, { redirect: "follow", headers: UA_HEADERS });
      if (res.ok && res.url) params = extractShareParams(res.url) || params;
    } catch {
      // 跟随失败按原链接继续（可能本身就是可直接取参的长链）
    }
  }
  if (!params || (!params.shareToken && !params.shareRecordId)) {
    return { code: 400, msg: "无法从链接中提取星绘分享参数（share_code/share_id）" };
  }

  // 社区分享开放接口（免 Cookie）
  let payload;
  try {
    const res = await fetch(BUTTERFLY_API_URL, {
      method: "POST",
      headers: { ...UA_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        share_record_id: params.shareRecordId || "",
        from_h5: true,
        share_token: params.shareToken || "",
        extra_params: { aid: AID, app_name: "星绘" },
      }),
    });
    if (!res.ok) {
      return { code: 400, msg: `星绘接口请求失败（HTTP ${res.status}）` };
    }
    payload = await res.json();
  } catch (e) {
    return { code: 400, msg: `星绘接口请求异常：${e.message}` };
  }

  // status_code 非 0 为业务失败（分享失效/内容删除）
  const statusInfo = payload?.status_info && typeof payload.status_info === "object" ? payload.status_info : {};
  const statusCode = statusInfo.status_code ?? payload?.status_code ?? 0;
  if (statusCode !== 0) {
    const tip = statusInfo.status_msg || payload?.message || "";
    return { code: 404, msg: `星绘内容已失效或删除${tip ? `：${tip}` : ""}` };
  }

  const { title, desc, authorName, avatar, cover, videoUrl, images } = extractShareMedia(
    payload?.share_record
  );
  if (!videoUrl && images.length === 0) {
    return { code: 404, msg: "星绘作品中未找到可下载的媒体（图片或视频）" };
  }

  return {
    code: 200,
    msg: "解析成功",
    data: {
      title: title || "星绘作品",
      desc: desc || undefined,
      type: videoUrl ? "video" : "image",
      author: authorName,
      avatar,
      cover: cover || images[0] || "",
      url: videoUrl || images[0],
      images: images.length > 0 ? images : undefined,
    },
  };
}

export default xinghuiParse;
