// Resource Timing can expose cached requests that never reach webRequest.
(() => {
  const observed = new Set();
  let address = location.href;
  const masters = /^https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/\d+\/(?:pu\/)?pl\/[^/?#]+\.m3u8(?:[?#]|$)/i;
  new PerformanceObserver(list => {
    if (address !== location.href) {
      address = location.href;
      observed.clear();
    }
    const urls = [];
    for (const entry of list.getEntries()) {
      if (!masters.test(entry.name) || observed.has(entry.name)) continue;
      if (observed.size >= 300) observed.clear();
      observed.add(entry.name);
      urls.push(entry.name);
      if (urls.length === 100) break;
    }
    if (urls.length) {
      chrome.runtime.sendMessage({ target: "background", type: "X_PLAYLISTS", address, urls }).catch(() => {});
    }
  }).observe({ type: "resource", buffered: true });
})();
