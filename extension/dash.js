import { readPlaylist } from "./hls/network.js";
import { httpUrl } from "./hls/playlist.js";

const maxSegments = 40_000;
const videoCodecs = /(?:^|,)\s*(?:avc[13]|hvc1|hev1|av01|vp09)(?:\.|$|,)/i;
const audioCodecs = /(?:^|,)\s*(?:mp4a|opus|ac-3|ec-3)(?:\.|$|,)/i;

export function compatibleTrack(kind, codec) {
  return !codec || (kind === "video" ? videoCodecs : audioCodecs).test(codec);
}

function selectTracks(tracks, quality) {
  const video = tracks.video.filter(track => compatibleTrack("video", track.codec));
  video.sort((first, second) => second.height - first.height
    || Number(/^avc[13]/.test(second.codec)) - Number(/^avc[13]/.test(first.codec))
    || second.bandwidth - first.bandwidth);
  const cap = Number(quality);
  const selected = Number.isInteger(cap) && cap > 0
    ? video.find(track => track.height <= cap) || video.at(-1)
    : video[0];
  if (!selected) throw new Error("该 DASH 视频没有当前版本可封装的视频轨道。");
  const audio = tracks.audio.filter(track => compatibleTrack("audio", track.codec));
  audio.sort((first, second) => Number(/^mp4a/.test(second.codec)) - Number(/^mp4a/.test(first.codec))
    || second.bandwidth - first.bandwidth);
  if (tracks.audio.length && !audio.length) throw new Error("该 DASH 视频没有当前版本可封装的音轨。");
  return { ...selected.plan, audio: audio[0]?.plan, height: selected.height, mimeType: "video/mp4", extension: "mp4" };
}

const children = (node, name) => [...node.children].filter(item => item.localName === name);
const child = (node, name) => children(node, name)[0];
const hasProtection = nodes => nodes.some(node => child(node, "ContentProtection"));

function seconds(value) {
  if (!value) return undefined;
  const result = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!result) return undefined;
  const [, days = 0, hours = 0, minutes = 0, secs = 0] = result;
  return Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(secs);
}

function integer(value, fallback, minimum = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error("DASH 清单中的分片时间或编号无效。");
  return parsed;
}

function range(value) {
  if (!value) return undefined;
  const bounds = /^(\d+)-(\d+)$/.exec(value);
  if (!bounds) throw new Error("DASH 清单中的字节范围无效。");
  const start = integer(bounds[1]);
  return { start, end: integer(bounds[2], undefined, start) };
}

function expandTemplate(template, variables, base) {
  if (!template) throw new Error("DASH 清单缺少分片地址。");
  const rendered = template.replace(/\$\$|\$(\w+)(?:%0(\d+)d)?\$/g, (token, key, width) => {
    if (token === "$$") return "$";
    if (!Object.hasOwn(variables, key) || variables[key] === undefined) {
      throw new Error("DASH 清单使用了无法展开的地址变量。");
    }
    return String(variables[key]).padStart(Math.min(Number(width || 0), 20), "0");
  });
  return httpUrl(rendered, base);
}

function templatePlan(nodes, base, variables, presentationDuration) {
  const attrs = Object.assign({}, ...nodes.map(node => Object.fromEntries(
    [...node.attributes].map(value => [value.name, value.value]),
  )));
  const timeline = nodes.map(node => child(node, "SegmentTimeline")).filter(Boolean).at(-1);
  const scale = integer(attrs.timescale, 1, 1);
  let number = integer(attrs.startNumber, 1);
  const timeOffset = integer(attrs.presentationTimeOffset, 0);
  const segments = [];
  const append = (start, duration, count) => {
    if (!Number.isSafeInteger(count) || count < 1 || count > maxSegments - segments.length) {
      throw new Error("DASH 分片数量超出范围或缺少完整的点播时长。");
    }
    let time = start;
    for (let index = 0; index < count; index++) {
      segments.push({ url: expandTemplate(attrs.media, { ...variables, Number: number++, Time: time }, base) });
      time += duration;
    }
    return time;
  };
  if (timeline) {
    const spans = children(timeline, "S");
    let nextTime = 0;
    for (let index = 0; index < spans.length; index++) {
      const span = spans[index];
      const start = integer(span.getAttribute("t"), nextTime);
      const duration = integer(span.getAttribute("d"), 0, 1);
      if (!duration) throw new Error("DASH 分片缺少有效时长。");
      const repeat = integer(span.getAttribute("r"), 0, -1);
      const stop = repeat === -1
        ? integer(spans[index + 1]?.getAttribute("t"), timeOffset + presentationDuration * scale)
        : undefined;
      nextTime = append(start, duration, repeat === -1 ? Math.ceil((stop - start) / duration) : repeat + 1);
    }
  } else {
    const duration = integer(attrs.duration, 0, 1);
    append(timeOffset, duration, Math.ceil(presentationDuration * scale / duration));
  }
  if (!segments.length) throw new Error("DASH 清单没有可下载的分片。");
  const init = { url: expandTemplate(attrs.initialization, variables, base) };
  return { kind: "fmp4", init, segments };
}

function listPlan(nodes, base) {
  const init = nodes.map(node => child(node, "Initialization")).filter(Boolean).at(-1);
  const entries = nodes.map(node => children(node, "SegmentURL")).filter(items => items.length).at(-1);
  if (!init || !entries || entries.length > maxSegments) throw new Error("DASH 的分片列表不完整。");
  return {
    kind: "fmp4",
    init: { url: httpUrl(init.getAttribute("sourceURL") || base, base), range: range(init.getAttribute("range")) },
    segments: entries.map(node => ({
      url: httpUrl(node.getAttribute("media") || base, base), range: range(node.getAttribute("mediaRange")),
    })),
  };
}

function representation(track, manifest, presentationDuration) {
  const { nodes, codec, kind, width, height, bandwidth } = track;
  const base = nodes.reduce((url, node) => {
    const next = child(node, "BaseURL")?.textContent.trim();
    return next ? httpUrl(next, url) : url;
  }, manifest);
  const segmentMethod = level => ["SegmentTemplate", "SegmentList", "SegmentBase"].find(name => child(level, name));
  const method = nodes.map(segmentMethod).filter(Boolean).at(-1);
  const definitions = nodes.map(node => method && child(node, method)).filter(Boolean);
  const variables = { RepresentationID: nodes.at(-1).getAttribute("id"), Bandwidth: bandwidth };
  let plan;
  if (method === "SegmentTemplate") plan = templatePlan(definitions, base, variables, presentationDuration);
  else if (method === "SegmentList") plan = listPlan(definitions, base);
  else if (base !== manifest && !new URL(base).pathname.endsWith("/")) plan = wholeTrack([base]);
  else throw new Error("DASH 清单没有给出可下载的媒体地址。");
  return { kind, codec, width, height, bandwidth, plan };
}

export function wholeTrack(urls) {
  return { kind: "whole", segments: [urls.map(url => ({ url }))] };
}

export function parseDash(text, url, quality) {
  const document = new DOMParser().parseFromString(text, "application/xml");
  const mpd = document.documentElement;
  if (mpd.localName !== "MPD" || document.doctype) throw new Error("服务器没有返回有效的 DASH 清单。");
  if (mpd.getAttribute("type") === "dynamic") throw new Error("该 DASH 清单是直播流。当前仅支持点播。");
  const periods = children(mpd, "Period");
  if (periods.length !== 1) throw new Error("当前仅支持单个播放周期的 DASH 点播。");
  const [period] = periods;
  const duration = seconds(period.getAttribute("duration"))
    ?? seconds(mpd.getAttribute("mediaPresentationDuration"));
  const tracks = { video: [], audio: [] };
  let hasAudio = false;
  let protectedTrack = false;
  for (const adaptation of children(period, "AdaptationSet")) {
    for (const variant of children(adaptation, "Representation")) {
      const read = name => variant.getAttribute(name) || adaptation.getAttribute(name);
      const mime = read("mimeType");
      const kind = read("contentType") || mime?.split("/")[0];
      if (!["audio", "video"].includes(kind)) continue;
      hasAudio ||= kind === "audio";
      const nodes = [mpd, period, adaptation, variant];
      if (hasProtection(nodes)) {
        protectedTrack = true;
        continue;
      }
      const codec = read("codecs") || "";
      if ((mime && !mime.endsWith("/mp4")) || !compatibleTrack(kind, codec)) continue;
      tracks[kind].push({
        nodes, kind, codec,
        width: Number(read("width")) || 0, height: Number(read("height")) || 0,
        bandwidth: Number(read("bandwidth")) || 0,
      });
    }
  }
  if (!tracks.video.length || (hasAudio && !tracks.audio.length)) {
    throw new Error(protectedTrack
      ? "该 DASH 清单的画面或声音受 DRM 保护。"
      : "该 DASH 清单没有可合并的 MP4 视频和音轨。");
  }
  // Select representations before expanding their segment lists.
  for (const kind of ["video", "audio"]) {
    tracks[kind] = tracks[kind].map(track => ({
      ...track, get plan() { return representation(track, url, duration).plan; },
    }));
  }
  return selectTracks(tracks, quality);
}

export async function planDash(url, { signal, quality, tracks } = {}) {
  if (tracks) return selectTracks(tracks, quality);
  const playlist = await readPlaylist(url, signal);
  return parseDash(playlist.text, playlist.url, quality);
}
