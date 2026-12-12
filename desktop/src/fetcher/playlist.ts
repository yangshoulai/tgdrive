// M3U8 播放列表解析（docs/desktop-client-design.md §7.9）：规则沿用服务端 src/tgdrive/offline/hls.py 的 parse_playlist。
// 本机用 FFmpeg 直接复制编码，不限制 H.264／AAC。
import { checkedUrl } from "./request.js";

export type Key = { url: string; iv: string | null };
export type Asset = { url: string; range: [number, number] | null; key: Key | null };
export type Segment = { asset: Asset; duration: number; init: Asset | null; discontinuity: boolean };
export type Variant = { url: string; label: string; bandwidth: number; audio: string | null };
export type Playlist = { variants: Variant[]; segments: Segment[]; sequence: number; duration: number };

export const MAX_SEGMENTS = 20000;

function attributes(value: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of value.matchAll(/([A-Z0-9-]+)=("[^"\r\n]*"|[^,]*)/g)) result[match[1]] = match[2].replace(/^"|"$/g, "");
  return result;
}

function byteRange(value: string, url: string, previous: [string, number] | null): [number, number] {
  const match = /^([0-9]+)(?:@([0-9]+))?$/.exec(value);
  if (!match) throw new Error("M3U8 字节范围不正确");
  const length = Number(match[1]);
  let offset: number;
  if (match[2] !== undefined) offset = Number(match[2]);
  else if (previous && previous[0] === url) offset = previous[1];
  else throw new Error("M3U8 隐式字节范围缺少同一资源的前一个范围");
  if (length <= 0 || !Number.isSafeInteger(offset + length)) throw new Error("M3U8 字节范围不正确");
  return [offset, length];
}

const resolve = (base: string, value: string) => checkedUrl(new URL(value, base).toString());

export function isPlaylist(text: string) { return text.replace(/^﻿/, "").trimStart().startsWith("#EXTM3U"); }

export function parsePlaylist(text: string, baseUrl: string): Playlist {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines[0] !== "#EXTM3U") throw new Error("来源不是有效的 M3U8 播放列表");
  const variants: Variant[] = [], segments: Segment[] = [];
  const audioGroups = new Map<string, string>();
  let duration: number | null = null, pending: Record<string, string> | null = null, key: Key | null = null, init: Asset | null = null;
  let rangeText: string | null = null, previous: [string, number] | null = null, previousMap: [string, number] | null = null;
  let discontinuity = false, sequence = 0, ended = false;
  for (const line of lines.slice(1)) {
    const value = line.includes(":") ? line.slice(line.indexOf(":") + 1) : "";
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = attributes(value);
      if ("VIDEO" in pending) throw new Error("暂不支持外置视频组的 M3U8");
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const values = attributes(value);
      if (values.TYPE === "AUDIO" && values.URI) {
        const group = values["GROUP-ID"] ?? "";
        if (!audioGroups.has(group) || values.DEFAULT === "YES") audioGroups.set(group, resolve(baseUrl, values.URI));
      }
    } else if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
      const values = attributes(value);
      if (values.METHOD === "NONE") key = null;
      else if (values.METHOD === "AES-128" && (values.KEYFORMAT ?? "identity") === "identity" && values.URI) {
        let iv = values.IV ?? null;
        if (iv !== null) {
          if (!/^0[xX][0-9a-fA-F]{1,32}$/.test(iv)) throw new Error("M3U8 AES 初始向量不正确");
          iv = iv.slice(2).padStart(32, "0");
        }
        key = { url: resolve(baseUrl, values.URI), iv };
      } else throw new Error("暂不支持 DRM 或 SAMPLE-AES 的 M3U8；仅支持普通 AES-128");
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const values = attributes(value);
      if (!values.URI) throw new Error("M3U8 初始化分片缺少地址");
      const url = resolve(baseUrl, values.URI);
      const span: [number, number] | null = "BYTERANGE" in values ? byteRange(values.BYTERANGE, url, previousMap) : null;
      previousMap = span ? [url, span[0] + span[1]] : null;
      if (key && key.iv === null) throw new Error("AES-128 初始化分片必须指定 IV");
      init = { url, range: span, key };
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) rangeText = value;
    else if (line === "#EXT-X-DISCONTINUITY") discontinuity = true;
    else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      if (segments.length || !/^[0-9]{1,15}$/.test(value)) throw new Error("M3U8 媒体序号不正确");
      sequence = Number(value);
    } else if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
      if (!/^[0-9]+$/.test(value)) throw new Error("M3U8 时间线序号不正确");
    } else if (["#EXT-X-GAP", "#EXT-X-DEFINE", "#EXT-X-PART:", "#EXT-X-PRELOAD", "#EXT-X-I-FRAMES-ONLY"].some(prefix => line.startsWith(prefix))) {
      throw new Error("暂不支持缺失分片、变量替换或低延迟直播的 M3U8");
    } else if (line === "#EXT-X-ENDLIST") ended = true;
    else if (line.startsWith("#EXTINF:")) {
      const seconds = Number(value.split(",")[0]);
      if (!Number.isFinite(seconds) || !(seconds > 0 && seconds <= 3600)) throw new Error("M3U8 分片时长不正确");
      duration = seconds;
    } else if (!line.startsWith("#")) {
      const url = resolve(baseUrl, line);
      if (pending !== null) {
        const resolution = pending.RESOLUTION ?? "";
        let label = /^[0-9]{1,5}x[0-9]{1,5}$/.test(resolution) ? resolution : "视频";
        const bandwidth = Number(pending["AVERAGE-BANDWIDTH"] ?? pending.BANDWIDTH ?? "0") || 0;
        if (bandwidth > 0) label += ` · ${(bandwidth / 1_000_000).toFixed(1)} Mbps`;
        variants.push({ url, label, bandwidth, audio: pending.AUDIO ?? null });
        if (variants.length > 32) throw new Error("M3U8 清晰度选项超过 32 个");
        pending = null;
      } else if (duration !== null) {
        const span: [number, number] | null = rangeText !== null ? byteRange(rangeText, url, previous) : null;
        previous = span ? [url, span[0] + span[1]] : null;
        segments.push({ asset: { url, range: span, key }, duration, init, discontinuity });
        rangeText = null; discontinuity = false; duration = null;
        if (segments.length > MAX_SEGMENTS) throw new Error(`M3U8 分片超过 ${MAX_SEGMENTS} 个`);
      } else throw new Error("M3U8 中存在缺少时长或清晰度说明的链接");
    }
  }
  if (pending !== null || duration !== null || rangeText !== null || (variants.length && segments.length)) throw new Error("M3U8 播放列表不完整");
  if (!variants.length && (!segments.length || !ended)) throw new Error("仅支持已经结束的 M3U8 点播视频，暂不支持直播");
  for (const variant of variants) variant.audio = variant.audio !== null ? audioGroups.get(variant.audio) ?? null : null;
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return { variants, segments, sequence, duration: segments.reduce((sum, item) => sum + item.duration, 0) };
}
