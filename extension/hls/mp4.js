const INVALID_BOX = '服务器返回的 MP4 分片结构不完整。';

export class BoxStream {
  #header = new Uint8Array(16);
  #headerSize = 8;
  #headerBytes = 0;
  #remaining = 0;
  #pending;
  #forbidden;

  constructor(required, forbidden) {
    this.#pending = new Set(required);
    this.#forbidden = new Set(forbidden);
  }

  push(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#remaining) {
        const skipped = Math.min(this.#remaining, chunk.length - offset);
        this.#remaining -= skipped;
        offset += skipped;
        continue;
      }

      const size = Math.min(this.#headerSize - this.#headerBytes, chunk.length - offset);
      this.#header.set(chunk.subarray(offset, offset + size), this.#headerBytes);
      this.#headerBytes += size;
      offset += size;
      if (this.#headerBytes < this.#headerSize) continue;

      const view = new DataView(this.#header.buffer);
      const shortSize = view.getUint32(0);
      if (shortSize === 1 && this.#headerSize === 8) {
        this.#headerSize = 16;
        continue;
      }

      const boxSize = shortSize === 1 ? Number(view.getBigUint64(8)) : shortSize;
      if (!Number.isSafeInteger(boxSize) || boxSize < this.#headerSize) throw new Error(INVALID_BOX);
      const type = String.fromCharCode(...this.#header.subarray(4, 8));
      if (this.#forbidden.has(type)) throw new Error('HLS 清单混用了 MP4 初始化数据和媒体分片。');
      this.#pending.delete(type);
      this.#remaining = boxSize - this.#headerSize;
      this.#headerBytes = 0;
      this.#headerSize = 8;
    }
  }

  finish() {
    if (this.#remaining || this.#headerBytes || this.#pending.size) {
      throw new Error(INVALID_BOX);
    }
  }
}

export function validateInitialization(bytes, probe, expected) {
  const boxes = new BoxStream(['ftyp', 'moov'], ['moof', 'mdat']);
  boxes.push(bytes);
  boxes.finish();

  let tracks;
  try {
    tracks = probe.tracks(bytes);
  } catch {
    throw new Error('无法读取 HLS 分片的 MP4 初始化数据。');
  }
  if (tracks.some(track => /^(?:enca|encv|enct|encs)$/i.test(track.codec))
    || probe.findBox(bytes, ['pssh']).length
    || probe.findBox(bytes, ['moov', 'pssh']).length) {
    throw new Error('该 HLS 视频含受保护的 MP4 轨道，无法下载。');
  }
  const type = expected || 'video';
  if (!tracks.some(track => track.type === type && track.codec)) {
    throw new Error(type === 'video' ? 'HLS 的 MP4 初始化数据中没有视频轨道。' : 'HLS 的 MP4 初始化数据中没有音频轨道。');
  }
  if (expected && tracks.filter(track => track.type === 'audio' || track.type === 'video').length !== 1) {
    throw new Error('独立的 HLS 音视频清单包含多条媒体轨道。');
  }
  if (!probe.findBox(bytes, ['moov', 'mvex']).length) {
    throw new Error('HLS 的 MP4 初始化数据不支持后续分片。');
  }
}
