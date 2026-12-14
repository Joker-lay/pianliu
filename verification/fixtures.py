"""Generate short synthetic video fixtures and serve them from two loopback origins."""

import contextlib
import html
import re
import struct
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


HLS_MIME = "application/vnd.apple.mpegurl"
TYPES = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ts": "video/mp2t",
    ".m3u8": HLS_MIME,
    ".mpd": "application/dash+xml",
}
RANGE = re.compile(r"bytes=(\d+)-(\d*)")


def ffmpeg_run(ffmpeg, *args):
    return subprocess.run(
        [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", *map(str, args)],
        check=True,
        capture_output=True,
        text=True,
    )


def generate(root, ffmpeg):
    """Create 3 seconds of original color bars and a test tone, never third-party media."""
    from_source = [
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-t", "3", "-pix_fmt", "yuv420p", "-threads", "2",
    ]
    ffmpeg_run(
        ffmpeg,
        *from_source,
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "24", "-sc_threshold", "0",
        "-c:a", "aac", "-movflags", "+faststart", root / "direct.mp4",
    )
    ffmpeg_run(
        ffmpeg, *from_source, "-c:v", "libvpx-vp9", "-b:v", "250k",
        "-c:a", "libopus", root / "second.webm",
    )

    hls_root = root / "stream"
    ts = hls_root / "ts"
    ts.mkdir(parents=True)
    ffmpeg_run(
        ffmpeg, "-i", root / "direct.mp4", "-c", "copy", "-hls_time", "1",
        "-hls_playlist_type", "vod", "-hls_segment_filename", ts / "part%02d.ts", ts / "index.m3u8",
    )
    fmp4 = hls_root / "fmp4"
    fmp4.mkdir()
    generate_fmp4(root / "direct.mp4", fmp4, ffmpeg)

    for track in ("video", "audio"):
        folder = hls_root / f"split-{track}"
        folder.mkdir()
        generate_fmp4(root / "direct.mp4", folder, ffmpeg, track=track)
    generate_dash(hls_root)
    (hls_root / "split-fmp4.m3u8").write_text(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Test",'
        'DEFAULT=YES,URI="split-audio/index.m3u8"\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=920000,RESOLUTION=320x180,AUDIO="audio"\nsplit-video/index.m3u8\n',
        encoding="utf-8",
    )

    (hls_root / "master.m3u8").write_text(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180\nts/index.m3u8\n',
        encoding="utf-8",
    )
    list_text = (hls_root / "ts" / "index.m3u8").read_text(encoding="utf-8")
    (hls_root / "live.m3u8").write_text(
        "\n".join(
            "ts/" + line if line.endswith(".ts") else line
            for line in list_text.splitlines()
            if not line.startswith(("#EXT-X-ENDLIST", "#EXT-X-PLAYLIST-TYPE"))
        ) + "\n",
        encoding="utf-8",
    )
    (hls_root / "protected.m3u8").write_text(
        '#EXTM3U\n#EXT-X-VERSION:5\n#EXT-X-TARGETDURATION:1\n'
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="/never-request-key",'
        'KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n'
        '#EXTINF:1.0,\nts/part00.ts\n#EXT-X-ENDLIST\n',
        encoding="utf-8",
    )
    (hls_root / "separate.m3u8").write_text(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Test",'
        'DEFAULT=YES,URI="ts/index.m3u8"\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=920000,AUDIO="audio"\nts/index.m3u8\n',
        encoding="utf-8",
    )
    (hls_root / "cancel.m3u8").write_text(
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXTINF:1.0,\ndelayed.ts\n#EXT-X-ENDLIST\n",
        encoding="utf-8",
    )
    (hls_root / "manifest.mpd").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" '
        'mediaPresentationDuration="PT3S"></MPD>\n',
        encoding="utf-8",
    )


def generate_fmp4(source, folder, ffmpeg, track=None):
    file = folder / "range.mp4"
    mapping = ["-map", "0:v:0" if track == "video" else "0:a:0"] if track else []
    spacing = ["-frag_duration", "1000000"] if track == "audio" else []
    ffmpeg_run(
        ffmpeg, "-i", source, *mapping, "-c", "copy",
        "-movflags", "empty_moov+default_base_moof+frag_keyframe", *spacing, file,
    )
    # Derive the ranges from MP4 boxes; older FFmpeg HLS muxers can place a
    # complete media fragment inside the EXT-X-MAP init on their own.
    data = file.read_bytes()
    offsets = []
    offset = 0
    tail = len(data)
    while offset < len(data):
        size, kind = struct.unpack_from(">I4s", data, offset)
        assert 8 <= size <= len(data) - offset, (size, offset, kind)
        if kind == b"moof":
            offsets.append(offset)
        elif kind == b"mfra":
            tail = offset
        offset += size
    assert len(offsets) >= 3, offsets
    lines = [
        "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:1", "#EXT-X-PLAYLIST-TYPE:VOD",
        f'#EXT-X-MAP:URI="range.mp4",BYTERANGE="{offsets[0]}@0"',
    ]
    for start, end in zip(offsets, offsets[1:] + [tail]):
        lines.extend(["#EXTINF:1.0,", f"#EXT-X-BYTERANGE:{end - start}@{start}", "range.mp4"])
    (folder / "index.m3u8").write_text("\n".join(lines) + "\n#EXT-X-ENDLIST\n", encoding="utf-8")


def generate_dash(root):
    variants = {"video": 'width="320" height="180" codecs="avc1.42C01E"', "audio": 'codecs="mp4a.40.2"'}
    adaptations = {"template": [], "list": [], "base": []}
    for track, attrs in variants.items():
        folder = root / f"split-{track}"
        playlist = (folder / "index.m3u8").read_text()
        init_length = int(re.search(r'BYTERANGE="(\d+)@0"', playlist)[1])
        media = [(int(length), int(start)) for length, start in re.findall(r"#EXT-X-BYTERANGE:(\d+)@(\d+)", playlist)]
        data = (folder / "range.mp4").read_bytes()
        (folder / "init.mp4").write_bytes(data[:init_length])
        for index, (length, start) in enumerate(media, 7):
            (folder / f"{track}-{index:02d}.m4s").write_bytes(data[start:start + length])

        prelude = f'<AdaptationSet mimeType="{track}/mp4"><Representation id="{track}" bandwidth="100000" {attrs}>'
        postlude = '</Representation></AdaptationSet>'
        adaptations["template"].append(prelude + f'<BaseURL>split-{track}/</BaseURL>'
            '<SegmentTemplate timescale="1000" startNumber="7" initialization="init.mp4" '
            'media="$RepresentationID$-$Number%02d$.m4s"><SegmentTimeline>'
            f'<S t="0" d="1000" r="{len(media) - 1}"/></SegmentTimeline></SegmentTemplate>' + postlude)
        entries = ''.join(f'<SegmentURL mediaRange="{start}-{start + length - 1}"/>' for length, start in media)
        adaptations["list"].append(prelude + f'<BaseURL>split-{track}/range.mp4</BaseURL>'
            f'<SegmentList><Initialization range="0-{init_length - 1}"/>{entries}</SegmentList>' + postlude)
        adaptations["base"].append(prelude + f'<BaseURL>split-{track}/range.mp4</BaseURL>'
            f'<SegmentBase><Initialization range="0-{init_length - 1}"/></SegmentBase>' + postlude)

    for name, content in adaptations.items():
        (root / f"dash-{name}.mpd").write_text(
            '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT3S"><Period>'
            + ''.join(content) + '</Period></MPD>', encoding="utf-8",
        )
    (root / "dash-protected.mpd").write_text(
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period>'
        '<AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/>'
        '<Representation id="video" codecs="avc1.42C01E"><BaseURL>unused.mp4</BaseURL></Representation>'
        '</AdaptationSet></Period></MPD>', encoding="utf-8",
    )


def source_page(title, body):
    return (
        '<!doctype html><meta charset="utf-8"><title>'
        + html.escape(title) + "</title><h1>" + html.escape(title) + "</h1>" + body
    ).encode()


@contextlib.contextmanager
def serve(root, artifacts=None, delayed_segment_release=None):
    artifacts = {} if artifacts is None else artifacts
    requests_seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            route = unquote(urlsplit(self.path).path)
            headers = {}
            status = 200
            if self.headers.get("Range"):
                headers["Accept-Ranges"] = "bytes"
            requests_seen.append((self.headers.get("Host"), route, self.headers.get("Range")))

            if route == "/direct":
                data, kind = source_page(
                    "直链验证样本", '<video id="video" controls src="/direct.mp4"></video>'
                ), "text/html; charset=utf-8"
            elif route == "/second":
                data, kind = source_page(
                    "另一个标签页", '<video id="video" controls src="/second.webm"></video>'
                ), "text/html; charset=utf-8"
            elif route in ("/stream", "/stream-other"):
                data, kind = source_page(
                    "跨域 HLS 验证样本" if route == "/stream" else "空标签页",
                    '<p id="origin">页面没有视频元素，媒体清单由脚本从另一主机请求。</p>',
                ), "text/html; charset=utf-8"
            elif route == "/play":
                data, kind = source_page("下载成品播放验证", '<video id="video" controls></video>'), "text/html; charset=utf-8"
            elif route in artifacts:
                media_path = artifacts[route]
                data, kind = media_path.read_bytes(), TYPES.get(media_path.suffix, "application/octet-stream")
            else:
                source = "stream/ts/part00.ts" if route == "/stream/delayed.ts" else route.lstrip("/")
                media_path = (root / source).resolve()
                if root.resolve() not in media_path.parents or not media_path.is_file():
                    self.send_error(404)
                    return
                data, kind = media_path.read_bytes(), TYPES.get(media_path.suffix, "application/octet-stream")

            if route == "/stream/delayed.ts" and delayed_segment_release is not None:
                delayed_segment_release.wait(timeout=15)

            bounds = self.headers.get("Range")
            if bounds:
                match = RANGE.fullmatch(bounds)
                if not match or int(match[1]) >= len(data):
                    self.send_error(416)
                    return
                start = int(match[1])
                end = min(int(match[2]), len(data) - 1) if match[2] else len(data) - 1
                headers["Content-Range"] = f"bytes {start}-{end}/{len(data)}"
                data, status = data[start:end + 1], 206
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin", "*"))
            self.send_header("Access-Control-Allow-Credentials", "true")
            self.send_header("Cache-Control", "no-store")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            if self.command != "HEAD":
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_port
        yield f"http://localhost:{port}", f"http://127.0.0.1:{port}", requests_seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
