async function request({url, range}, signal) {
  let response;
  try {
    response = await fetch(url, {
      signal,
      credentials: 'include',
      ...(range && {headers: {Range: `bytes=${range.start}-${range.end}`}}),
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('无法连接到媒体服务器。请检查网络和扩展的网站访问权限。');
  }
  if (!response.ok) {
    await response.body?.cancel();
    const hint = [401, 403, 410].includes(response.status) ? '。请刷新原网页并重新识别' : '';
    throw new Error(`媒体服务器返回 HTTP ${response.status}${hint}。`);
  }
  if (range) {
    const contentRange = response.headers.get('Content-Range');
    const match = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(contentRange ?? '');
    if (response.status !== 206 || Number(match?.[1]) !== range.start || Number(match?.[2]) !== range.end) {
      await response.body?.cancel();
      throw new Error('媒体服务器没有返回请求的字节范围。');
    }
  } else if (response.status === 206) {
    await response.body?.cancel();
    throw new Error('媒体服务器只返回了部分内容。');
  }
  return response;
}

async function readStream(response, limit, onChunk, signal) {
  const advertisedSize = Number(response.headers.get('Content-Length'));
  if (advertisedSize > limit) {
    await response.body?.cancel();
    throw new Error('单个 HLS 清单或分片超过当前处理上限。');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('媒体服务器未返回内容。');
  let bytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let read;
      try {
        read = await reader.read();
      } catch {
        signal?.throwIfAborted();
        throw new Error('读取媒体数据时连接中断。请重试下载。');
      }
      if (read.done) break;
      bytes += read.value.byteLength;
      if (bytes > limit) throw new Error('单个 HLS 清单或分片超过当前处理上限。');
      await onChunk(read.value);
    }
    if (!bytes) throw new Error('媒体服务器返回了空文件。');
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readMedia(resource, onChunk, {signal, limit = Infinity} = {}) {
  const rangeLength = resource.range ? resource.range.end - resource.range.start + 1 : undefined;
  const response = await request(resource, signal);
  const bytes = await readStream(response, Math.min(limit, rangeLength ?? Infinity), onChunk, signal);
  if (rangeLength !== undefined && bytes !== rangeLength) {
    throw new Error('服务器返回的分片字节数与清单不一致。');
  }
  return bytes;
}

export async function readPlaylist(url, signal) {
  const response = await request({url}, signal);
  const decoder = new TextDecoder();
  let text = '';
  await readStream(response, 4 * 1024 * 1024, chunk => {
    text += decoder.decode(chunk, {stream: true});
  }, signal);
  text += decoder.decode();
  return {text, url: response.url || url};
}
