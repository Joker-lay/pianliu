const PACKET_SIZE = 188;
export const TRANSPORT_PREFIX_BYTES = PACKET_SIZE * 512;

function readTable(data, pid, tableId) {
  const section = new Uint8Array(1_024);
  let length = 0;
  let collecting = false;
  for (let packet = 0; packet + PACKET_SIZE <= data.length; packet += PACKET_SIZE) {
    if (data[packet] !== 0x47) throw new Error('HLS 分片不是标准 MPEG-TS 数据。');
    const flags = data[packet + 3];
    if (flags & 0xc0) throw new Error('该 MPEG-TS 视频使用加密分片。');
    const packetPid = ((data[packet + 1] & 0x1f) << 8) | data[packet + 2];
    if (packetPid !== pid || !(flags & 0x10) || data[packet + 1] & 0x80) continue;
    const end = packet + PACKET_SIZE;
    let payload = packet + 4;
    if (flags & 0x20) payload += 1 + data[payload];
    if (payload >= end) continue;
    if (data[packet + 1] & 0x40) {
      payload += 1 + data[payload];
      length = 0;
      collecting = payload < end && data[payload] === tableId;
    }
    if (!collecting) continue;
    const count = Math.min(section.length - length, end - payload);
    section.set(data.subarray(payload, payload + count), length);
    length += count;
    if (length < 3) continue;
    const tableLength = 3 + (((section[1] & 0x0f) << 8) | section[2]);
    if (tableLength > section.length || tableLength < 12) break;
    if (length >= tableLength) return section.subarray(0, tableLength - 4);
  }
  throw new Error('无法在 HLS 分片中读取 MPEG-TS 轨道信息。');
}

export function transportTrackType(prefix) {
  const pat = readTable(prefix, 0, 0x00);
  const programs = [];
  for (let offset = 8; offset + 4 <= pat.length; offset += 4) {
    if (pat[offset] || pat[offset + 1]) {
      programs.push(((pat[offset + 2] & 0x1f) << 8) | pat[offset + 3]);
    }
  }
  if (programs.length !== 1) throw new Error('当前只支持包含单个节目的 HLS MPEG-TS 分片。');
  const pmt = readTable(prefix, programs[0], 0x02);
  let offset = 12 + (((pmt[10] & 0x0f) << 8) | pmt[11]);
  let video = 0;
  let audio = 0;
  while (offset + 5 <= pmt.length) {
    const type = pmt[offset];
    if (type === 0x1b) video++;
    else if (type === 0x0f) audio++;
    else if (type !== 0x15 && type !== 0x86) {
      throw new Error('该 MPEG-TS 分片包含当前不支持的轨道。可合并的轨道为 H.264 视频和 AAC 音频。');
    }
    offset += 5 + (((pmt[offset + 3] & 0x0f) << 8) | pmt[offset + 4]);
  }
  if (offset !== pmt.length || video !== 1 || audio > 1) {
    throw new Error('该 MPEG-TS 分片的轨道组合无法合并。');
  }
  return audio ? 'combined' : 'video';
}
