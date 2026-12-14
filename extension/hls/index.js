import './vendor/mux-mp4.min.mjs';
import {BoxStream, validateInitialization} from './mp4.js';
import {readMedia, readPlaylist} from './network.js';
import {httpUrl, parsePlaylist} from './playlist.js';
import {TRANSPORT_PREFIX_BYTES, transportTrackType} from './transport.js';

const {Transmuxer, probe} = globalThis.muxjs;
const MIB = 1024 * 1024;

export async function planHls(url, {signal, quality} = {}) {
  let current = httpUrl(url);
  const visited = new Set();
  let height;
  let audioUrl;
  for (let depth = 0; depth < 4; depth++) {
    if (visited.has(current)) throw new Error('HLS 主清单循环引用。');
    visited.add(current);
    const playlist = await readPlaylist(current, signal);
    const parsed = parsePlaylist(playlist.text, playlist.url, quality);
    if (!parsed.variant) {
      const plan = {...parsed, extension: 'mp4', mimeType: 'video/mp4', height};
      if (!audioUrl) return plan;
      const audio = await readPlaylist(audioUrl, signal);
      plan.audio = parsePlaylist(audio.text, audio.url);
      if (plan.kind !== 'fmp4' || plan.audio.kind !== 'fmp4') {
        throw new Error('当前只支持合并采用 fMP4 分片的独立音轨。');
      }
      return plan;
    }
    current = parsed.variant.url;
    height = parsed.variant.height || height;
    audioUrl = parsed.variant.audioUrl || audioUrl;
  }
  throw new Error('HLS 清单的嵌套层级过多。');
}

async function copyInitialization(resource, write, signal, expected) {
  const chunks = [];
  const size = await readMedia(resource, chunk => chunks.push(chunk), {signal, limit: 4 * MIB});
  const init = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    init.set(chunk, offset);
    offset += chunk.byteLength;
  }
  validateInitialization(init, probe, expected);
  signal?.throwIfAborted();
  await write(init);
  return size;
}

async function copyFragment(resource, write, signal) {
  const boxes = new BoxStream(['moof', 'mdat'], ['ftyp', 'moov']);
  const bytes = await readMedia(resource, async chunk => {
    boxes.push(chunk);
    await write(chunk);
  }, {signal});
  boxes.finish();
  return bytes;
}

function transportWriter(write, signal) {
  const transmuxer = new Transmuxer({remux: true});
  const frames = [];
  transmuxer.on('data', frame => frames.push(frame));
  let initialization;
  let expectedType;

  return async resource => {
    const prefix = expectedType ? null : new Uint8Array(TRANSPORT_PREFIX_BYTES);
    let prefixSize = 0;
    let first = true;
    const bytes = await readMedia(resource, chunk => {
      if (first && chunk.byteLength) {
        first = false;
        if (chunk[0] !== 0x47) throw new Error('该 HLS 分片不是当前支持的 MPEG-TS 或 fMP4 格式。');
      }
      if (prefix && prefixSize < prefix.length) {
        const part = chunk.subarray(0, prefix.length - prefixSize);
        prefix.set(part, prefixSize);
        prefixSize += part.byteLength;
      }
      transmuxer.push(chunk);
    }, {signal, limit: 48 * MIB});
    if (bytes % 188 !== 0) throw new Error('HLS 分片的 MPEG-TS 数据不完整。');
    if (prefix) expectedType = transportTrackType(prefix.subarray(0, prefixSize));
    transmuxer.flush();
    signal?.throwIfAborted();
    const frame = frames.shift();
    if (!frame?.data.byteLength || frames.length || frame.type !== expectedType) {
      throw new Error('该 MPEG-TS 分片无法完整封装为包含原始轨道的 MP4。');
    }
    if (!initialization) {
      initialization = frame.initSegment;
      await write(initialization);
    } else if (initialization.length !== frame.initSegment.length
      || initialization.some((byte, index) => byte !== frame.initSegment[index])) {
      throw new Error('该 HLS 视频中途变更了编码参数，无法完整合并。');
    }
    await write(frame.data);
    return bytes;
  };
}

async function copyWholeFile(sources, write, signal) {
  let lastError;
  for (const source of sources) {
    let started = false;
    let prefixBytes = 0;
    const pending = [];
    try {
      return await readMedia(source, async chunk => {
        if (started) return write(chunk);
        pending.push(chunk);
        prefixBytes += chunk.byteLength;
        if (prefixBytes < 8) return;
        const header = new Uint8Array(8);
        let offset = 0;
        for (const bytes of pending) {
          const part = bytes.subarray(0, header.length - offset);
          header.set(part, offset);
          offset += part.byteLength;
        }
        const box = String.fromCharCode(...header.subarray(4));
        if (!["ftyp", "styp", "moov"].includes(box)) throw new Error("站点没有返回有效的 MP4 媒体轨道。");
        started = true;
        for (const bytes of pending) await write(bytes);
        pending.length = 0;
      }, {signal}).then(bytes => {
        if (!started) throw new Error("MP4 媒体轨道不完整。");
        return bytes;
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (started) throw error;
      lastError = error;
    }
  }
  throw lastError || new Error("找不到可读取的媒体轨道。");
}

async function copyMedia(plan, write, signal, progress, expected) {
  const {init, kind, segments} = plan;
  if (init) progress(await copyInitialization(init, write, signal, expected), false);
  const save = kind === 'fmp4'
    ? resource => copyFragment(resource, write, signal)
    : kind === 'whole' ? resources => copyWholeFile(resources, write, signal)
      : transportWriter(write, signal);
  for (const segment of segments) {
    signal?.throwIfAborted();
    progress(await save(segment), true);
  }
}

export async function writeHls(plan, {write, stageTrack, signal, onProgress} = {}) {
  signal?.throwIfAborted();
  const totalSegments = plan.segments.length + (plan.audio?.segments.length || 0);
  let receivedBytes = 0;
  let completedSegments = 0;
  const report = (merging = false) => onProgress?.({completedSegments, totalSegments, receivedBytes, merging});
  const progress = (bytes, finished) => {
    receivedBytes += bytes;
    if (finished) completedSegments++;
    report();
  };
  report();
  if (plan.audio || plan.kind === 'whole') {
    const video = await stageTrack('video', output => copyMedia(plan, output, signal, progress, plan.audio ? 'video' : undefined));
    const audio = plan.audio
      ? await stageTrack('audio', output => copyMedia(plan.audio, output, signal, progress, 'audio'))
      : null;
    report(true);
    const {muxSeparateTracks} = await import('./separate-mp4.js');
    await muxSeparateTracks(video, audio, write, signal);
  } else {
    await copyMedia(plan, write, signal, progress);
  }
  signal?.throwIfAborted();
}
