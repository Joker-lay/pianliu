import { xMediaAddress } from "./x-media.js";

const directFormats = new Map([
  ["mp4", "MP4"], ["webm", "WebM"], ["mov", "MOV"], ["m4v", "M4V"],
  ["ogv", "Ogg"], ["mkv", "MKV"], ["avi", "AVI"], ["mpeg", "MPEG"], ["mpg", "MPEG"],
]);
const videoTypes = new Map([
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["video/quicktime", "mov"],
  ["video/x-m4v", "m4v"], ["video/ogg", "ogv"], ["video/x-matroska", "mkv"],
  ["video/x-msvideo", "avi"], ["video/mpeg", "mpeg"],
]);
const hlsTypes = new Set([
  "application/vnd.apple.mpegurl", "application/x-mpegurl", "application/mpegurl",
  "audio/mpegurl", "audio/x-mpegurl",
]);
const segmentExtensions = new Set(["ts", "m2ts", "m4s", "cmfv", "cmfa", "m4a", "aac", "mp3", "vtt"]);
const mediaExtensions = new Set([...directFormats.keys(), "m3u8", "m3u", "mpd", "ts"]);

export const networkOrigins = ["http://*/*", "https://*/*"];

export function parseHttpUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cleanName(value) {
  return Array.from(String(value || "").normalize("NFC")
    // Keep filenames within a single directory and remove invisible directional overrides.
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").replace(/^[.\s]+|[.\s]+$/g, ""))
    .slice(0, 55).join("").replace(/[.\s]+$/g, "");
}

export function outputFilename(value, extension) {
  let stem = cleanName(value);
  const existing = extensionOf(stem);
  if (mediaExtensions.has(existing)) stem = stem.slice(0, -(existing.length + 1)).trimEnd();
  if (!stem) stem = "网页视频";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = `视频 ${stem}`;
  return extension ? `${stem}.${extension}` : stem;
}

function dispositionName(value) {
  const encoded = value.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i);
  if (encoded) return decode(encoded[1].trim());
  const plain = value.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  return plain ? (plain[1] ?? plain[2]).trim() : "";
}

function extensionOf(name) {
  return name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() || "";
}

export function classifyMedia(value, { mime = "", disposition = "", fromVideo = false } = {}) {
  const url = parseHttpUrl(value);
  if (!url || url.href.length > 16384) return null;
  const xMedia = xMediaAddress(url);
  if (xMedia && !xMedia.master) return null;
  const pathName = decode(url.pathname.split("/").pop() || "");
  const suggested = dispositionName(disposition);
  const pathExtension = extensionOf(pathName);
  const nameExtension = extensionOf(suggested);
  const type = mime.toLowerCase().split(";", 1)[0].trim();

  if (["m3u8", "m3u"].includes(pathExtension) || hlsTypes.has(type)) {
    return {
      url: url.href, kind: "hls", format: "HLS", extension: "m3u8", pathName, suggested,
      xMediaId: xMedia?.id,
    };
  }
  if (pathExtension === "mpd" || type === "application/dash+xml") {
    return { url: url.href, kind: "dash", format: "DASH", extension: "mpd", pathName, suggested };
  }
  if (segmentExtensions.has(pathExtension) || type === "video/mp2t" || type.startsWith("audio/")) {
    return null;
  }

  const extension = [nameExtension, pathExtension, videoTypes.get(type)].find(ext => directFormats.has(ext));
  if (!extension && !fromVideo && !type.startsWith("video/")) return null;
  // These query parameters commonly make a URL represent just one chunk of a stream.
  if (["range", "bytestart", "byteend"].some(name => url.searchParams.has(name))) return null;
  return {
    url: url.href, kind: "direct", format: directFormats.get(extension) || "视频",
    extension: extension || "", pathName, suggested,
  };
}

export function makeCandidate(media, { source, title, width, height, bytes } = {}) {
  const suggested = cleanName(media.suggested);
  const pathName = cleanName(media.pathName);
  const pageTitle = typeof title === "string" ? title.trim().slice(0, 150) : "";
  const preferred = suggested || (media.kind === "direct" ? pathName || pageTitle : pageTitle || pathName);
  const filename = outputFilename(preferred, media.extension);
  const candidate = {
    id: media.xMediaId ? `hls:x:${media.xMediaId}` : `${media.kind}:${media.url}`,
    url: media.url,
    kind: media.kind,
    format: media.format,
    extension: media.extension,
    filename,
    title: pageTitle || outputFilename(preferred, ""),
    source,
  };
  if (media.xMediaId) candidate.xMediaId = media.xMediaId;
  if (width > 0 && height > 0) Object.assign(candidate, { width, height });
  if (bytes > 0 && Number.isSafeInteger(bytes)) candidate.bytes = bytes;
  return candidate;
}

export function mediaFromResponse(details, title) {
  if (details.statusCode < 200 || details.statusCode >= 300) return null;
  const headers = Object.fromEntries(
    (details.responseHeaders || [])
      .filter(header => typeof header.value === "string")
      .map(header => [header.name.toLowerCase(), header.value]),
  );
  const media = classifyMedia(details.url, {
    mime: headers["content-type"], disposition: headers["content-disposition"],
  });
  if (!media) return null;
  const rangeSize = headers["content-range"]?.match(/\/(\d+)$/)?.[1];
  const bytes = media.kind === "direct"
    ? Number(rangeSize || (details.statusCode !== 206 ? headers["content-length"] : 0))
    : 0;
  return makeCandidate(media, { source: "network", title: media.kind === "direct" ? "" : title, bytes });
}
