import {
  BlobSource, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MP4, Mp4OutputFormat, Output, StreamTarget,
} from './vendor/mediabunny-remux.mjs';

export async function muxSeparateTracks(video, audio, write, signal) {
  const videoInput = new Input({formats: [MP4], source: new BlobSource(video)});
  const audioInput = audio ? new Input({formats: [MP4], source: new BlobSource(audio)}) : null;
  let output;
  const streams = [];
  try {
    signal?.throwIfAborted();
    const format = new Mp4OutputFormat({fastStart: 'fragmented'});
    const videoTrack = await videoInput.getPrimaryVideoTrack();
    const audioTrack = await audioInput?.getPrimaryAudioTrack();
    if (!videoTrack || audioInput && !audioTrack) throw new Error('媒体文件缺少要合并的音视频轨道。');

    output = new Output({
      format,
      target: new StreamTarget(new WritableStream({
        write: chunk => write(chunk.data, chunk.position),
      }), {chunked: true, chunkSize: 2 * 1024 * 1024}),
    });

    const tracks = [videoTrack, audioTrack].filter(Boolean);
    for (const [index, track] of tracks.entries()) {
      const [codec, config] = await Promise.all([track.getCodec(), track.getDecoderConfig()]);
      const supported = index === 0 ? format.getSupportedVideoCodecs() : format.getSupportedAudioCodecs();
      if (!config || !supported.includes(codec)) throw new Error('该音视频编码无法无损封装为 MP4。');
      const source = index === 0 ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
      if (index === 0) output.addVideoTrack(source);
      else output.addAudioTrack(source);
      const packets = new EncodedPacketSink(track).packets();
      streams.push({packets, source, config, next: await packets.next()});
    }
    if (streams.some(stream => stream.next.done)) throw new Error('视频或音频轨道没有可合并的数据。');
    await output.start();

    let stream;
    // Iterators keep decode order within each track. Choose which track writes next by presentation time.
    while ((stream = streams.reduce((earliest, item) => item.next.done ? earliest
      : !earliest || item.next.value.timestamp < earliest.next.value.timestamp ? item : earliest, null))) {
      signal?.throwIfAborted();
      await stream.source.add(stream.next.value, stream.config ? {decoderConfig: stream.config} : undefined);
      stream.config = undefined;
      stream.next = await stream.packets.next();
      if (stream.next.done) stream.source.close();
    }
    signal?.throwIfAborted();
    await output.finalize();
  } finally {
    if (output?.state === 'started') await output.cancel().catch(() => {});
    await Promise.all(streams.map(stream => stream.packets.return().catch(() => {})));
    videoInput.dispose();
    audioInput?.dispose();
  }
}
