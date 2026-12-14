"""End-to-end checks against an unpacked extension and generated local media."""

import argparse
import json
import os
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from fixtures import ffmpeg_run, generate, serve


EXTENSION = Path(__file__).resolve().parents[1] / "extension"
SITE_ORIGINS = ["http://*/*", "https://*/*"]


def extension_id(context):
    cdp = context.browser.new_browser_cdp_session()
    info, = cdp.send("Extensions.getExtensions")["extensions"]
    assert info["name"] == "片流", info
    return cdp, info["id"]


def target_tab(cdp, url):
    entries = cdp.send("Target.getTargets", {
        "filter": [{"type": "tab", "exclude": False}, {"exclude": True}],
    })["targetInfos"]
    target, = [target for target in entries if target["url"] == url]
    return target["targetId"]


def tab_id(panel, url):
    return panel.evaluate(
        "async url => (await chrome.tabs.query({})).find(tab => tab.url === url)?.id", url,
    )


def permission_present(panel):
    return panel.evaluate("origins => chrome.permissions.contains({origins})", SITE_ORIGINS)


def launch_context(playwright, profile, extension, headed, browser_executable=None):
    return playwright.chromium.launch_persistent_context(
        str(profile),
        channel=None if browser_executable else "chromium",
        executable_path=str(browser_executable) if browser_executable else None,
        headless=not headed,
        accept_downloads=True,
        args=[
            f"--disable-extensions-except={extension}",
            f"--load-extension={extension}",
            "--enable-unsafe-extension-debugging",
        ],
    )


def poll(panel, expression, arg, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = panel.evaluate(expression, arg)
        if value:
            return value
        # Let Playwright process messages and the extension finish async I/O.
        panel.wait_for_timeout(80)
    raise TimeoutError(expression)


def wait_for_state(panel, tab, check):
    poll(
        panel,
        """async ([tabId, check]) => {
          const {state} = await chrome.runtime.sendMessage({target: "background", type: "GET_STATE", tabId});
          if (!state) return false;
          const checks = {
            network: state.networkEnabled,
            noNetwork: !state.networkEnabled,
            candidates: state.candidates.length > 0,
            empty: state.candidates.length === 0,
          };
          return checks[check];
        }""",
        [tab, check],
    )


def read_state(panel, tab):
    state = panel.evaluate(
        """async tabId => (await chrome.runtime.sendMessage({
          target: "background", type: "GET_STATE", tabId
        })).state""",
        tab,
    )
    assert state is not None
    return state


def fetch_manifest(page, media_origin, name):
    assert page.locator("video").count() == 0
    page.evaluate(
        """async url => {
          const response = await fetch(url);
          if (!response.ok) throw Error(response.status);
          await response.text();
        }""",
        f"{media_origin}/stream/{name}",
    )


def candidate(panel, kind, key=None):
    selector = panel.locator(f'[data-testid="candidate"][data-kind="{kind}"]')
    expect(selector).to_have_count(1)
    if key:
        expect(selector).to_have_attribute("data-key", key)
    return selector


def download(panel, downloads, card, media_name):
    observed = panel.evaluate("async () => (await chrome.downloads.search({})).map(item => item.id)")
    jobs = panel.locator('[data-testid="job"][data-state="complete"]')
    prior_jobs = jobs.count()
    card.get_by_test_id("download").click(timeout=10_000)
    try:
        result = poll(
            panel,
            """async old => (await chrome.downloads.search({state: "complete"}))
                .find(item => !old.includes(item.id)) || false""",
            observed,
            timeout=18,
        )
    except TimeoutError as error:
        raise AssertionError(f"{media_name}: {panel.locator('body').inner_text()}") from error
    file_path = Path(result["filename"])
    assert file_path.is_file(), (file_path, result, list(downloads.iterdir()))
    assert file_path.parent.resolve() == downloads.resolve(), file_path
    assert file_path.stat().st_size > 0, file_path
    expect(jobs).to_have_count(prior_jobs + 1)
    return file_path


def verify_playback(context, page_origin, artifacts, ffmpeg, path, label):
    assert path.suffix == ".mp4", path
    ffmpeg_run(ffmpeg, "-xerror", "-i", path, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-")
    route = f"/artifact/{label}{path.suffix}"
    artifacts[route] = path
    player = context.new_page()
    try:
        player.goto(page_origin + "/play")
        result = player.evaluate(
            """src => new Promise((resolve, reject) => {
              const video = document.querySelector('video');
              const timeout = setTimeout(() => reject(Error("Video did not seek at " + src)), 9000);
              video.addEventListener('error', () => reject(Error(video.error?.message)), { once: true });
              video.addEventListener('seeked', () => {
                clearTimeout(timeout);
                resolve({ width: video.videoWidth, height: video.videoHeight,
                  duration: video.duration, seek: video.currentTime });
              }, { once: true });
              video.addEventListener('canplay', () => { video.currentTime = 1.5; }, { once: true });
              video.src = src;
            })""",
            route,
        )
    finally:
        player.close()
    assert (result["width"], result["height"]) == (320, 180), result
    assert 2.75 <= result["duration"] <= 3.35, result
    assert abs(result["seek"] - 1.5) < 0.08, result
    print(f"PASS {label}: {path.stat().st_size:,} bytes, {result['width']}x{result['height']}, "
          f"{result['duration']:.2f}s, AAC + H.264 decode and seek", flush=True)


def reject_hls(context, panel, page_origin, media_origin, name, pattern):
    source = context.new_page()
    try:
        source.goto(page_origin + f"/stream?test={name}")
        source.bring_to_front()
        source.wait_for_load_state("networkidle")
        panel.get_by_test_id("scan").click(timeout=10_000)
        fetch_manifest(source, media_origin, name)
        card = candidate(panel, "hls", f"hls:{media_origin}/stream/{name}")
        card.get_by_test_id("download").click(timeout=10_000)
        expect(panel.get_by_test_id("job").filter(has_text=pattern)).to_be_visible(timeout=10_000)
    finally:
        source.close()
    print(f"PASS unsupported {name} reports a reason", flush=True)


def verify_cancel(context, panel, page_origin, media_origin, requests, release_segment):
    source = context.new_page()
    try:
        source.goto(page_origin + "/stream?test=cancel")
        source.bring_to_front()
        panel.get_by_test_id("scan").click(timeout=10_000)
        fetch_manifest(source, media_origin, "cancel.m3u8")
        card = candidate(panel, "hls", f"hls:{media_origin}/stream/cancel.m3u8")
        download_ids = "async () => (await chrome.downloads.search({})).map(item => item.id)"
        old = panel.evaluate(download_ids)
        card.get_by_test_id("download").click(timeout=10_000)
        until = time.monotonic() + 8
        while not any(path == "/stream/delayed.ts" for _, path, _ in requests):
            assert time.monotonic() < until, panel.locator("body").inner_text()
            panel.wait_for_timeout(75)
        panel.get_by_test_id("cancel").click(timeout=10_000)
        canceled = panel.locator('[data-testid="job"][data-state="canceled"]')
        expect(canceled).to_be_visible()
        release_segment.set()
        # Let the server's delayed response finish after cancellation.
        panel.wait_for_timeout(300)
        expect(canceled).to_be_visible()
        assert panel.evaluate(download_ids) == old
    finally:
        release_segment.set()
        source.close()
    print("PASS cancellation during an in-flight HLS segment leaves no browser download", flush=True)


def install_network_for_headless(source, destination):
    """Use Chromium install-time grant for the headless test profile only.

    Headless Chromium cannot click its native discretionary permission prompt.
    The only fixture manifest difference supplies that same permission on install.
    """
    shutil.copytree(source, destination)
    manifest = destination / "manifest.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    assert set(SITE_ORIGINS) <= set(data.get("optional_host_permissions", [])), data
    data["host_permissions"] = [*data.get("host_permissions", []), *data.pop("optional_host_permissions")]
    manifest.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def direct_suite(context, cdp, panel, page, downloads, fixtures, page_origin, artifacts, ffmpeg, screenshot):
    page.bring_to_front()
    page_id = tab_id(panel, page.url)
    assert page_id is not None, panel.evaluate("chrome.tabs.query({})")
    panel.get_by_test_id("scan").click(timeout=10_000)
    card = candidate(panel, "direct")
    saved = download(panel, downloads, card, "MP4 direct")
    assert saved.read_bytes() == (fixtures / "direct.mp4").read_bytes()
    verify_playback(context, page_origin, artifacts, ffmpeg, saved, "MP4 direct")

    second = context.new_page()
    second.goto(page_origin + "/second")
    second.wait_for_load_state("networkidle")
    second.bring_to_front()
    cdp.send("Extensions.triggerAction", {
        "id": panel.url.split("/")[2], "targetId": target_tab(cdp, second.url),
    })
    panel.get_by_test_id("scan").click(timeout=10_000)
    second_id = tab_id(panel, second.url)
    wait_for_state(panel, second_id, "candidates")
    assert all(c["url"].endswith("/second.webm") for c in read_state(panel, second_id)["candidates"])
    assert all(c["url"].endswith("/direct.mp4") for c in read_state(panel, page_id)["candidates"])
    saved = download(panel, downloads, candidate(panel, "direct"), "WebM direct")
    assert saved.suffix == ".webm"
    assert saved.read_bytes() == (fixtures / "second.webm").read_bytes()
    second.close()
    page.bring_to_front()
    print("PASS WebM byte equality and per-tab state isolation", flush=True)
    if screenshot:
        panel.screenshot(path=str(screenshot))

    # An ordinary browser download should never appear in Pianliu's history.
    ordinary = context.new_page()
    ordinary.goto(page_origin + "/stream-other")
    ordinary.evaluate("""() => {
        const link = document.createElement('a');
        link.href = '/direct.mp4';
        link.download = 'ordinary-browser-download.mp4';
        document.body.append(link);
        link.click();
    }""")
    poll(panel, """async () => (await chrome.downloads.search({state: 'complete'}))
        .find(item => item.filename.endsWith('ordinary-browser-download.mp4')) || false""", None, timeout=15)
    ordinary.close()
    page.bring_to_front()
    panel.get_by_test_id("history-tab").click()
    history = panel.get_by_test_id("history-item")
    expect(history).to_have_count(2)
    expect(history.first).to_contain_text("second.webm")
    expect(history.last).to_contain_text("direct.mp4")
    expect(panel.get_by_test_id("history-view")).not_to_contain_text("ordinary-browser-download.mp4")
    print("PASS history combines Pianliu downloads from separate tabs and excludes browser downloads", flush=True)


def verify_history_after_restart(playwright, profile, extension, downloads, browser_executable):
    saved = downloads / "direct.mp4"
    saved.rename(downloads / "renamed-direct.mp4")
    context = launch_context(playwright, profile, extension, False, browser_executable)
    try:
        _, eid = extension_id(context)
        panel = context.new_page()
        panel.set_viewport_size({"width": 270, "height": 680})
        panel.goto(f"chrome-extension://{eid}/panel/index.html")
        panel.get_by_test_id("history-tab").click()
        records = panel.get_by_test_id("history-item")
        expect(records).to_have_count(2)
        missing = records.filter(has_text="direct.mp4")
        expect(missing).to_have_attribute("data-state", "missing", timeout=15000)
        expect(missing).to_contain_text("文件已移动、改名或删除")
        expect(missing.get_by_test_id("show-history-download")).to_have_count(0)

        panel.evaluate("""() => {
            const write = navigator.clipboard.writeText.bind(navigator.clipboard);
            navigator.clipboard.writeText = async path => {
                await write(path);
                window.copiedFolder = path;
            };
            const showDefaultFolder = chrome.downloads.showDefaultFolder.bind(chrome.downloads);
            chrome.downloads.showDefaultFolder = async () => {
                await showDefaultFolder();
                window.openedDefaultFolder = true;
            };
        }""")
        missing.get_by_test_id("copy-history-folder").click()
        expect(panel.get_by_role("status").filter(has_text="文件夹路径已复制")).to_be_visible()
        assert panel.evaluate("window.copiedFolder") == str(downloads) + os.sep

        worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
        worker.evaluate("""() => {
            const show = chrome.downloads.show.bind(chrome.downloads);
            chrome.downloads.show = async id => {
                await show(id);
                await chrome.storage.session.set({ revealedHistoryDownload: id });
            };
        }""")
        available = records.filter(has_text="second.webm")
        reveal = available.get_by_test_id("show-history-download")
        expect(reveal).to_have_text("打开所在文件夹")
        tabs_before = len(context.pages)
        reveal.click()
        panel.wait_for_function("""async id => {
            const { revealedHistoryDownload } = await chrome.storage.session.get('revealedHistoryDownload');
            return revealedHistoryDownload === id;
        }""", arg=int(available.get_attribute("data-key")))
        panel.get_by_test_id("history-folder").click()
        panel.wait_for_function("window.openedDefaultFolder === true")
        assert len(context.pages) == tabs_before

        assert panel.evaluate("() => document.documentElement.scrollWidth <= innerWidth")
        reply = panel.evaluate("""async () => {
            const ordinary = (await chrome.downloads.search({})).find(item => item.filename.endsWith('ordinary-browser-download.mp4'));
            return chrome.runtime.sendMessage({target: 'background', type: 'SHOW_HISTORY_DOWNLOAD', id: ordinary.id});
        }""")
        assert reply["ok"] is False, reply
        panel.get_by_test_id("scan-tab").click()
        expect(panel.get_by_test_id("history-view")).not_to_be_visible()
    finally:
        context.close()
    print("PASS history survives restart, invokes native folder actions and copies the original directory of a renamed file", flush=True)


def network_suite(context, panel, page, downloads, page_origin, media_origin, artifacts, requests, ffmpeg,
                  release_segment):
    assert permission_present(panel)
    for route, label in (
        ("master.m3u8", "HLS MPEG-TS to MP4"),
        ("fmp4/index.m3u8", "HLS fMP4 byte range"),
        ("split-fmp4.m3u8", "HLS separate fMP4 audio and video"),
    ):
        if page.url != "about:blank":
            page.goto("about:blank")
        page.goto(page_origin + "/stream")
        page.bring_to_front()
        page.wait_for_load_state("networkidle")
        panel.get_by_test_id("scan").click(timeout=10_000)
        tab = tab_id(panel, page.url)
        wait_for_state(panel, tab, "network")
        fetch_manifest(page, media_origin, route)
        wait_for_state(panel, tab, "candidates")
        source, = read_state(panel, tab)["candidates"]
        assert source["kind"] == "hls" and source["source"] == "network", source
        assert source["url"] == f"{media_origin}/stream/{route}", source
        saved = download(panel, downloads, candidate(panel, "hls", source["id"]), label)
        verify_playback(context, page_origin, artifacts, ffmpeg, saved, label)
    ranges = [rng for host, path, rng in requests
              if host.startswith("127.0.0.1:") and path == "/stream/fmp4/range.mp4" and rng]
    assert len(set(ranges)) >= 4, ranges
    print(f"PASS cross-origin network discovery and {len(set(ranges))} distinct byte ranges", flush=True)
    verify_cancel(context, panel, page_origin, media_origin, requests, release_segment)
    reject_hls(context, panel, page_origin, media_origin, "live.m3u8", re.compile("直播|点播"))
    reject_hls(context, panel, page_origin, media_origin, "protected.m3u8", re.compile("DRM|加密|保护"))
    reject_hls(context, panel, page_origin, media_origin, "separate.m3u8", re.compile("音轨|音频"))
    assert all(url != "/never-request-key" for _host, url, _range in requests), requests
    for method in ("template", "list", "base", "protected"):
        source = context.new_page()
        source.goto(page_origin + "/stream-other")
        source.bring_to_front()
        panel.get_by_test_id("scan").click(timeout=10_000)
        asset = f"dash-{method}.mpd"
        fetch_manifest(source, media_origin, asset)
        card = candidate(panel, "dash", f"dash:{media_origin}/stream/{asset}")
        expect(card.get_by_test_id("copy-link")).to_be_visible()
        if method == "protected":
            card.get_by_test_id("download").click()
            expect(panel.get_by_test_id("job").filter(has_text="DRM")).to_be_visible()
            print("PASS protected DASH is rejected", flush=True)
        else:
            label = f"DASH {method} with separate audio and video"
            saved = download(panel, downloads, card, label)
            verify_playback(context, page_origin, artifacts, ffmpeg, saved, label)
        source.close()

    bili = "https://www.bilibili.com/video/BV1LocalTest/"
    payload = {"data": {"dash": {"duration": 3,
        "video": [{"id": 80, "codecs": "avc1.42C01E", "width": 320, "height": 180, "bandwidth": 900000,
                   "baseUrl": media_origin + "/unavailable.m4s", "backupUrl": [media_origin + "/stream/split-video/range.mp4"]}],
        "audio": [{"id": 30280, "codecs": "mp4a.40.2", "bandwidth": 96000,
                   "base_url": media_origin + "/stream/split-audio/range.mp4"}],
    }}}
    context.route(bili, lambda route: route.fulfill(status=200, content_type="text/html", body=
        f'<title>Bilibili fixture</title><video></video><script>window.__playinfo__={json.dumps(payload)};'
        'document.querySelector("video").src=URL.createObjectURL(new MediaSource());</script>'))
    page.goto(bili)
    page.bring_to_front()
    panel.get_by_test_id("scan").click(timeout=10_000)
    card = candidate(panel, "dash", "dash:bilibili:/video/BV1LocalTest/:1")
    expect(card).to_contain_text("0:03")
    saved = download(panel, downloads, card, "Bilibili playback metadata and fallback CDN")
    verify_playback(context, page_origin, artifacts, ffmpeg, saved, "Bilibili playback metadata and fallback CDN")
    assert any(url == "/unavailable.m4s" for _host, url, _range in requests)


def x_discovery_suite(playwright, profile, extension, browser_executable):
    status_id, primary_id, reply_id = "9000000000000000001", "9000000000000000002", "9000000000000000003"
    post = f"https://x.com/fixture/status/{status_id}"
    cdn = "https://video.twimg.com/amplify_video"
    primary = f"{cdn}/{primary_id}/pl/primary.m3u8?tag=29"
    reply = f"{cdn}/{reply_id}/pl/reply.m3u8?tag=29"
    rendition = f"{cdn}/{reply_id}/pl/avc1/1920x1080/child.m3u8"
    init = f"{cdn}/{reply_id}/vid/avc1/0/0/1920x1080/init.mp4"
    payload = {"data": {"tweet_result_by_rest_id": {"result": {
        "rest_id": status_id,
        "legacy": {"full_text": "主帖样本"},
        "media_entities2": [{
            "id_str": primary_id,
            "original_info": {"width": 3840, "height": 2160},
            "video_info": {"duration_millis": 150000, "variants": [
                {"content_type": "application/x-mpegURL", "url": primary},
            ]},
        }],
    }}}}
    body = f'''<!doctype html><meta charset="utf-8"><title>X fixture</title>
      <article><div data-testid="tweetText">主帖样本</div><a href="{post}/history">timestamp</a>
        <video poster="https://pbs.twimg.com/amplify_video_thumb/{primary_id}/img/poster.jpg"></video>
      </article>
      <script>window.postData = {json.dumps(json.dumps(payload, ensure_ascii=False), ensure_ascii=False)};</script>
      <script>
        document.querySelector('video').src = URL.createObjectURL(new MediaSource());
        Promise.all({json.dumps([reply, rendition, init])}.map(url => fetch(url))).then(() => document.title = 'X loaded');
      </script>'''
    context = launch_context(playwright, profile, extension, False, browser_executable)
    try:
        _, eid = extension_id(context)
        worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
        context.route(post, lambda route: route.fulfill(status=200, content_type="text/html", body=body))
        context.route("https://pbs.twimg.com/**", lambda route: route.fulfill(status=204))
        context.route("https://video.twimg.com/**", lambda route: route.fulfill(
            status=200, content_type="video/mp4" if route.request.url == init else "application/x-mpegurl",
            headers={"Access-Control-Allow-Origin": "https://x.com"}, body="#EXTM3U\n",
        ))
        page = context.pages[0]
        page.goto(post)
        expect(page).to_have_title("X loaded")
        assert page.locator("video").get_attribute("src").startswith("blob:https://x.com/")
        for _ in range(80):
            cached = worker.evaluate("""async () => Object.values(await chrome.storage.session.get(null))
              .flatMap(state => state.candidates || [])""")
            if any(item.get("xMediaId") == reply_id for item in cached):
                break
            page.wait_for_timeout(50)
        assert [item["xMediaId"] for item in cached] == [reply_id], cached
        panel = context.new_page()
        panel.goto(f"chrome-extension://{eid}/panel/index.html")
        expect(panel.get_by_test_id("candidate")).to_have_count(2)
        card = panel.get_by_test_id("candidate").first
        expect(card).to_contain_text("主帖样本")
        expect(card).to_contain_text("2:30")
        assert card.locator("select").locator("option[value='2160']").count() == 1
        assert not permission_present(panel)
    finally:
        context.close()
    print("PASS X masters before opening the panel, blob video, scoped permissions, and primary-post metadata", flush=True)


def run_context(playwright, profile, ext, downloads, headed, callback, initial_url=None, browser_executable=None):
    downloads.mkdir()
    defaults = profile / "Default"
    defaults.mkdir(parents=True)
    (defaults / "Preferences").write_text(json.dumps({"download": {
        "default_directory": str(downloads), "directory_upgrade": True, "prompt_for_download": False,
    }}), encoding="utf-8")
    context = launch_context(playwright, profile, ext, headed, browser_executable)
    try:
        cdp, ext_id = extension_id(context)
        page = context.pages[0]
        cdp.send("Browser.setDownloadBehavior", {
            "behavior": "allow", "downloadPath": str(downloads), "eventsEnabled": True,
        })
        if initial_url:
            if not context.service_workers:
                context.wait_for_event("serviceworker")
            page.goto(initial_url)
            page.wait_for_load_state("networkidle")
            cdp.send("Extensions.triggerAction", {"id": ext_id, "targetId": target_tab(cdp, page.url)})
        panel = context.new_page()
        panel.set_viewport_size({"width": 404, "height": 760})
        panel.goto(f"chrome-extension://{ext_id}/panel/index.html")
        panel.wait_for_load_state("networkidle")
        callback(context, cdp, panel, page, downloads)
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ffmpeg", default=os.environ.get("FFMPEG") or shutil.which("ffmpeg"))
    parser.add_argument("--screenshot", type=Path)
    parser.add_argument("--headed", action="store_true", help="show the isolated browser")
    parser.add_argument("--extension-dir", type=Path, default=EXTENSION, help="load this unpacked extension directory")
    parser.add_argument("--browser-executable", type=Path, help="use this Chromium-based browser executable")
    args = parser.parse_args()
    if not args.ffmpeg:
        parser.error("FFmpeg with libx264 and VP9 is needed for synthetic fixtures. Use --ffmpeg PATH.")
    extension = args.extension_dir.resolve()
    assert (extension / "manifest.json").is_file(), extension
    artifacts = {}
    release_segment = threading.Event()
    with tempfile.TemporaryDirectory(prefix="pianliu-e2e-") as scratch:
        workdir = Path(scratch)
        direct_downloads = workdir / "downloads 片流 #%"
        fixtures = workdir / "fixtures"
        fixtures.mkdir()
        generate(fixtures, args.ffmpeg)
        with serve(fixtures, artifacts, release_segment) as (page_origin, media_origin, requests), sync_playwright() as p:
            run_context(
                p, workdir / "profile-direct", extension, direct_downloads, args.headed,
                lambda context, cdp, panel, page, downloads:
                    direct_suite(context, cdp, panel, page, downloads, fixtures, media_origin, artifacts,
                                 args.ffmpeg, args.screenshot),
                initial_url=media_origin + "/direct",
                browser_executable=args.browser_executable,
            )
            verify_history_after_restart(p, workdir / "profile-direct", extension, direct_downloads, args.browser_executable)
            x_discovery_suite(p, workdir / "profile-x", extension, args.browser_executable)
            fixture_ext = workdir / "extension-network"
            install_network_for_headless(extension, fixture_ext)
            run_context(
                p, workdir / "profile-network", fixture_ext, workdir / "downloads-network", args.headed,
                lambda context, _cdp, panel, page, downloads:
                    network_suite(context, panel, page, downloads, page_origin, media_origin,
                                  artifacts, requests, args.ffmpeg, release_segment),
                browser_executable=args.browser_executable,
            )


if __name__ == "__main__":
    main()
