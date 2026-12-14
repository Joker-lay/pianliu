const MAX_SEGMENTS = 40_000;

function attributes(value) {
  const entries = Object.create(null);
  const pattern = /\s*([A-Z0-9-]+)=("[^"]*"|[^,"]+)\s*(,|$)/gy;
  let cursor = 0;
  while (cursor < value.length) {
    const match = pattern.exec(value);
    if (!match || Object.hasOwn(entries, match[1])) {
      throw new Error('HLS 清单的属性格式不正确。');
    }
    const field = match[2].trim();
    entries[match[1]] = field.startsWith('"') ? field.slice(1, -1) : field;
    cursor = pattern.lastIndex;
  }
  return entries;
}

export function httpUrl(value, base) {
  const address = value ? String(value) : '';
  if (!address || address.includes('{$')) {
    throw new Error('HLS 清单缺少有效的媒体地址。');
  }
  let url;
  try {
    url = new URL(address, base);
  } catch {
    throw new Error('HLS 媒体地址无效。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('HLS 只支持通过 HTTP 或 HTTPS 请求媒体。');
  }
  url.hash = '';
  return url.href;
}

function byteRange(value, url, previous) {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value);
  const length = Number(match?.[1]);
  const start = match?.[2] !== undefined
    ? Number(match[2])
    : previous?.url === url ? previous.range?.end + 1 : undefined;
  const end = start + length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || length < 1) {
    throw new Error('HLS 清单的分片字节范围无效。');
  }
  return {start, end};
}

function unchangedMap(first, current) {
  return first?.url === current?.url
    && first?.range?.start === current?.range?.start
    && first?.range?.end === current?.range?.end;
}

function variantPlaylist(lines, sourceUrl, quality) {
  const variants = [];
  const audioGroups = new Map();
  let pending;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const rendition = attributes(line.slice('#EXT-X-MEDIA:'.length));
      if (rendition.TYPE === 'AUDIO' && rendition['GROUP-ID']) {
        const group = rendition['GROUP-ID'];
        const choices = audioGroups.get(group) || [];
        choices.push(rendition);
        audioGroups.set(group, choices);
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      if (pending) throw new Error('HLS 主清单缺少清晰度地址。');
      pending = attributes(line.slice('#EXT-X-STREAM-INF:'.length));
    } else if (!line.startsWith('#')) {
      if (!pending) throw new Error('HLS 主清单的清晰度条目无效。');
      variants.push({
        url: httpUrl(line, sourceUrl),
        height: Number(pending.RESOLUTION?.split('x')[1]) || 0,
        bandwidth: Number(pending['AVERAGE-BANDWIDTH'] || pending.BANDWIDTH) || 0,
        audio: pending.AUDIO,
        audioOnly: pending.CODECS
          && pending.CODECS.split(',').every(codec => /^(?:mp4a|ac-3|ec-3|opus|fLaC)\b/i.test(codec.trim())),
      });
      pending = undefined;
    }
  }
  if (pending || !variants.length) throw new Error('HLS 主清单缺少清晰度地址。');
  const videoVariants = variants.filter(variant => !variant.audioOnly);
  if (!videoVariants.length) throw new Error('该 HLS 清单仅包含音频。');
  const usable = videoVariants.filter(variant => !variant.audio || audioGroups.has(variant.audio));
  if (!usable.length) throw new Error('HLS 主清单没有为视频提供有效的音轨地址。');
  usable.sort((left, right) => right.height - left.height || right.bandwidth - left.bandwidth);

  const cap = Number(quality);
  const availableHeights = usable.filter(variant => variant.height);
  const selected = Number.isInteger(cap) && cap > 0 && availableHeights.length
    ? availableHeights.find(variant => variant.height <= cap) || availableHeights.at(-1)
    : usable[0];
  const renditions = audioGroups.get(selected.audio) || [];
  const audio = renditions.find(item => item.DEFAULT === 'YES')
    || renditions.find(item => item.AUTOSELECT === 'YES') || renditions[0];
  return {...selected, audioUrl: audio?.URI ? httpUrl(audio.URI, sourceUrl) : undefined};
}

function mediaPlaylist(lines, sourceUrl) {
  if (!lines.includes('#EXT-X-ENDLIST')) {
    throw new Error('该 HLS 清单仍在更新。当前只支持已结束的点播。');
  }
  const segments = [];
  let init = null;
  let currentMap = null;
  let pendingRange;
  let pendingSegment = false;

  for (const line of lines) {
    if (line === '#EXT-X-DISCONTINUITY' || line === '#EXT-X-GAP') {
      throw new Error('该 HLS 播放列表有时间轴断点或缺失分片，无法完整合并。');
    }
    if (line === '#EXT-X-I-FRAMES-ONLY') {
      throw new Error('该 HLS 清单只包含用于预览的关键帧。');
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const map = attributes(line.slice('#EXT-X-MAP:'.length));
      const url = httpUrl(map.URI, sourceUrl);
      currentMap = {
        url,
        range: map.BYTERANGE ? byteRange(map.BYTERANGE, url, currentMap) : undefined,
      };
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      if (pendingRange !== undefined) throw new Error('HLS 分片重复指定了字节范围。');
      pendingRange = line.slice('#EXT-X-BYTERANGE:'.length);
    } else if (line.startsWith('#EXTINF:')) {
      if (pendingSegment) throw new Error('HLS 清单缺少分片地址。');
      pendingSegment = true;
    } else if (!line.startsWith('#')) {
      if (!pendingSegment) throw new Error('HLS 清单的分片条目无效。');
      if (segments.length === MAX_SEGMENTS) throw new Error('该 HLS 清单的分片数量超过处理上限。');
      const url = httpUrl(line, sourceUrl);
      const range = pendingRange === undefined ? undefined : byteRange(pendingRange, url, segments.at(-1));
      if (!segments.length) init = currentMap;
      if (!unchangedMap(init, currentMap)) {
        throw new Error('该 HLS 视频中途切换初始化分片，无法完整合并。');
      }
      segments.push({url, range});
      pendingRange = undefined;
      pendingSegment = false;
    }
  }
  if (pendingSegment || pendingRange !== undefined || !segments.length) {
    throw new Error('HLS 清单缺少完整的媒体分片。');
  }
  return {init, segments, kind: init ? 'fmp4' : 'ts'};
}

export function parsePlaylist(text, sourceUrl, quality) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('服务器返回的内容不是有效的 HLS 清单。');

  for (const line of lines) {
    if ((line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:'))
      && attributes(line.slice(line.indexOf(':') + 1)).METHOD !== 'NONE') {
      throw new Error('该 HLS 视频含加密分片，无法下载。');
    }
  }

  if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'))) {
    return {variant: variantPlaylist(lines, sourceUrl, quality)};
  }
  return mediaPlaylist(lines, sourceUrl);
}
