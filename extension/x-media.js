export const xVideoOrigin = "https://video.twimg.com/*";

export function isXPage(url) {
  return url?.protocol === "https:" && ["x.com", "twitter.com"].includes(url.hostname);
}

export function xMediaAddress(url) {
  if (url.protocol !== "https:" || url.hostname !== "video.twimg.com") return null;
  const match = /^\/(?:amplify_video|ext_tw_video)\/(\d+)\/(?:pu\/)?(pl|vid|aud)\/(.+)$/.exec(url.pathname);
  if (!match) return null;
  const [, id, part, file] = match;
  if (part === "pl" && /^[^/]+\.m3u8$/i.test(file)) return { id, master: true };
  // A complete MP4 has a resolution in the path, while fMP4 init and media segments have time ranges.
  if (part === "vid" && /^(?:[a-z0-9]+\/)?\d+x\d+\/[^/]+\.mp4$/i.test(file)) return null;
  return { id, master: false };
}

export function xPosterId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "pbs.twimg.com") return null;
    return /^\/(?:amplify_video_thumb|ext_tw_video_thumb)\/(\d+)\//.exec(url.pathname)?.[1] || null;
  } catch {
    return null;
  }
}
