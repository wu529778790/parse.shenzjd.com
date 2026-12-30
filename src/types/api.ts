import type { VideoPlatformKey } from "@/config/video-platforms";

/** 多分P / 多清晰度视频项（bilibili 等） */
export interface ParsedVideoItem {
  title?: string;
  url: string;
  /** 时长（秒） */
  duration?: number;
  /** 格式化时长，如 "00:02:59" */
  durationFormat?: string;
  /** 清晰度标签，如 "高清 1080P+" */
  accept?: string[];
  /** 封面图（抖音合集等） */
  cover?: string;
  /** 平台视频 ID（抖音合集等） */
  awemeId?: string;
  /** 点赞数（抖音合集等） */
  like?: number;
}

/**
 * 统一媒体解析数据结构 —— 所有平台解析成功后 data 的契约。
 *
 * 由服务端 `normalize-result` 归一化产出；前端只消费本结构，
 * 平台特有字段（音乐/统计）作为可选扩展保留在同一对象内。
 */
export interface ParseData {
  // —— 内容信息 ——
  title?: string;
  desc?: string;
  /** 内容类型：video / image / music / text / live（live 表示直播流） */
  type?: "video" | "image" | "music" | "text" | "live";
  /** 视频时长（毫秒，抖音等平台） */
  duration?: number;

  // —— 直播扩展（抖音直播等） ——
  /** 直播状态：4=直播中，其他为未开播/已结束 */
  liveStatus?: number;
  /** 观看人数（字符串，如 "2.9万"） */
  liveViewerCount?: string;
  /** 多清晰度直播流（FLV） */
  liveQualities?: { name: string; url: string }[];
  /** 直播间 ID */
  roomId?: string;
  /** 直播间分享链接 */
  shareUrl?: string;

  // —— 作者信息 ——
  author?: string;
  authorId?: string;
  avatar?: string;

  // —— 媒体 ——
  /** 封面图 */
  cover?: string;
  /** 主媒体直链（视频 / 音乐 / 单图） */
  url?: string;
  /** 音频直链（背景音乐 / 原声），前端据此提供「下载音频」 */
  audioUrl?: string;
  /** 图集 */
  images?: string[];
  /** 多分P / 多清晰度列表（bilibili） */
  videos?: ParsedVideoItem[];
  /** 合集总集数（抖音合集等） */
  totalEpisodes?: number;

  // —— 音乐扩展（汽水音乐等） ——
  name?: string;
  lyrics?: string;
  core?: string;
  copyright?: string;

  // —— 平台特有统计（保留，抖音等） ——
  like?: number;
  time?: number | string;
  uid?: string;
  music?: { author: string; avatar: string };

  /** 蜜罐标记：命中黑名单。接口维持 200 宣传口径，前端据此展示带 IP 的申诉引导 */
  honeypot?: boolean;
  /** 蜜罐场景下的真实客户端 IP（XFF 倒数第二跳），便于误封用户截图联系号主 */
  clientIp?: string;
  /** 蜜罐场景下的风控原因说明 */
  riskReason?: string;
}

export interface ApiResponse {
  code: number;
  msg: string;
  platform?: VideoPlatformKey;
  data?: ParseData;
}
