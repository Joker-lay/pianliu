import { classifyMedia, makeCandidate, outputFilename, parseHttpUrl } from "./media.js";
import { wholeTrack } from "./dash.js";

function track(item) {
  if (!item) return null;
  const alternatives = item.backupUrl || item.backup_url;
  const urls = [item.baseUrl || item.base_url, ...(Array.isArray(alternatives) ? alternatives : [])]
    .map(parseHttpUrl).filter(Boolean)
    .map(url => url.href);
  if (!urls.length) return null;
  return {
    codec: item.codecs || "",
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
    bandwidth: Number(item.bandwidth) || 0,
    plan: wholeTrack([...new Set(urls)].slice(0, 4)),
  };
}

export function bilibiliCandidates(payload, address, pageTitle) {
  const page = parseHttpUrl(address);
  if (!payload || !page || !(page.hostname === "bilibili.com" || page.hostname.endsWith(".bilibili.com"))) return [];
  let data;
  try {
    const envelope = JSON.parse(payload);
    data = envelope.data || envelope.result;
  } catch {
    return [];
  }
  if (!data) return [];
  const title = (pageTitle || "哔哩哔哩视频").replace(/_哔哩哔哩(?:_bilibili)?$/i, "");
  const video = (Array.isArray(data.dash?.video) ? data.dash.video : []).slice(0, 48).map(track).filter(Boolean);
  const audio = (Array.isArray(data.dash?.audio) ? data.dash.audio : []).slice(0, 12).map(track).filter(Boolean);
  if (video.length) {
    const highest = video.reduce((first, second) => second.height > first.height ? second : first, video[0]);
    return [{
      id: `dash:bilibili:${page.pathname}:${page.searchParams.get("p") || "1"}`,
      url: page.href, kind: "dash", format: "DASH", extension: "mp4", source: "page",
      title, filename: outputFilename(title, "mp4"), duration: Number(data.dash.duration || data.timelength / 1000),
      width: highest.width, height: highest.height, qualities: [...new Set(video.map(item => item.height).filter(Boolean))].sort((a, b) => b - a),
      tracks: { video, audio },
    }];
  }
  if (Array.isArray(data.durl) && data.durl.length === 1) {
    const source = classifyMedia(data.durl[0].url);
    if (source?.kind === "direct") return [makeCandidate(source, { title, source: "page" })];
  }
  return [];
}
