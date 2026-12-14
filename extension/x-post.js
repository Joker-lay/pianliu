import { classifyMedia, makeCandidate } from "./media.js";
import { isXPage } from "./x-media.js";

export function xStatus(url) {
  if (!isXPage(url)) return null;
  const match = /^\/[A-Za-z0-9_]+\/status\/(\d+)(?:\/|$)/.exec(url.pathname);
  return match ? { id: match[1], url: `${url.origin}${match[0].replace(/\/$/, "")}` } : null;
}

function postCandidates(tweet, fallbackTitle) {
  const title = tweet.legacy?.full_text || fallbackTitle;
  const items = tweet.media_entities2 || tweet.legacy?.extended_entities?.media;
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const info = item.video_info;
    if (!Array.isArray(info?.variants)) return [];
    const variants = info.variants.map(variant => ({
      bitrate: variant.bitrate || 0,
      media: classifyMedia(variant.url, { mime: variant.content_type || "" }),
    })).filter(({ media }) => media && new URL(media.url).hostname === "video.twimg.com");
    // The master playlist permits explicit quality selection, and a plain MP4 also works for older posts.
    const best = variants.find(({ media }) => media.xMediaId && media.xMediaId === item.id_str)
      || variants.filter(({ media }) => media.kind === "direct").sort((a, b) => b.bitrate - a.bitrate)[0];
    if (!best) return [];
    return [{
      ...makeCandidate(best.media, {
        source: "page", title, width: item.original_info?.width, height: item.original_info?.height,
      }),
      duration: Number(info.duration_millis || 0) / 1000,
      primary: true,
    }];
  });
}

export function embeddedXMedia(scripts, statusId, fallbackTitle) {
  for (const script of scripts) {
    if (!script.includes("video.twimg.com/")) continue;
    // X embeds public post data as JSON text inside a JavaScript string. Parse the data without executing scripts.
    for (const [token] of script.matchAll(/"(?:[^"\\\r\n]|\\.)*"/g)) {
      if (!token.includes("video.twimg.com/") || !token.includes(statusId)) continue;
      let data;
      try {
        data = JSON.parse(JSON.parse(token)).data;
      } catch {
        continue;
      }
      const result = data?.tweet_result_by_rest_id?.result;
      const tweet = result?.tweet || result;
      if (tweet?.rest_id === statusId) {
        const candidates = postCandidates(tweet, fallbackTitle);
        if (candidates.length) return candidates;
      }
    }
  }
  return [];
}

export async function publicXMedia(status, title) {
  const response = await fetch(status.url, {
    credentials: "omit", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return [];
  const html = await response.text();
  // Pass only inline scripts carrying CDN metadata to the JSON parser.
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(match => match[1]).filter(script => script.includes("video.twimg.com/"));
  return embeddedXMedia(scripts, status.id, title);
}
