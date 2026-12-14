// This function is serialized by chrome.scripting and runs in the tab's isolated world.
export function scanPageMedia() {
  const sources = [];
  const xVideos = [];
  const isX = ["x.com", "twitter.com"].includes(location.hostname);
  const isBilibili = location.hostname === "bilibili.com" || location.hostname.endsWith(".bilibili.com");
  const statusPath = location.pathname.match(/^\/[^/]+\/status\/\d+/)?.[0];
  const seen = new Set();
  const record = (url, information) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    sources.push({ url, ...information });
  };

  // Open shadow roots are accessible even when a player uses web components.
  const roots = [document];
  for (let index = 0; index < roots.length; index += 1) {
    const walker = document.createTreeWalker(roots[index], NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (node.localName !== "video") continue;
      const title = node.getAttribute("aria-label") || node.getAttribute("title") || document.title;
      const info = { title, width: node.videoWidth, height: node.videoHeight, fromVideo: true };
      if (isX && node.poster && xVideos.length < 100) {
        const article = node.closest("article");
        const text = article?.querySelector('[data-testid="tweetText"]')?.textContent?.trim();
        const primary = !!statusPath && !!article && [...article.querySelectorAll('a[href*="/status/"]')].some(link =>
          link.pathname === statusPath || link.pathname === `${statusPath}/history` || link.pathname === `${statusPath}/analytics`);
        xVideos.push({
          poster: node.poster, title: (text || title).slice(0, 150), width: info.width, height: info.height,
          duration: Number.isFinite(node.duration) ? node.duration : 0, primary,
        });
      }
      const alternatives = [...node.querySelectorAll("source[src]")];
      const selected = node.currentSrc || node.src;
      record(selected, { ...info, mime: alternatives.find(source => source.src === selected)?.type || "" });
      for (const source of alternatives) record(source.src, { ...info, mime: source.type });
    }
  }

  // Resource timing can reveal named manifests which were fetched before the panel opened.
  for (const entry of performance.getEntriesByType("resource").reverse()) {
    if (sources.length >= 100) break;
    if (/\.(?:m3u8|m3u|mpd|mp4|webm|mov|m4v|ogv|mkv|avi|mpeg|mpg)(?:[?#]|$)/i.test(entry.name)) {
      record(entry.name, { title: document.title });
    }
  }
  const xPayloads = isX ? [...document.scripts].filter(script => !script.src && script.textContent.includes("video.twimg.com/"))
    .slice(0, 8).map(script => script.textContent.slice(0, 256 * 1024)) : [];
  let biliPayload;
  if (isBilibili) {
    for (const script of document.scripts) {
      const code = script.textContent.trimStart();
      const assignment = /^(?:window\.)?__playinfo__\s*=\s*(?=\{)/.exec(code);
      if (!assignment) continue;
      const start = assignment[0].length;
      let depth = 0;
      let quoted = false;
      for (let index = start; index < Math.min(code.length, start + 1024 * 1024); index++) {
        const character = code[index];
        if (quoted && character === "\\") index++;
        else if (character === '"') quoted = !quoted;
        else if (!quoted && character === "{") depth++;
        else if (!quoted && character === "}" && --depth === 0) {
          biliPayload = code.slice(start, index + 1);
          break;
        }
      }
      if (biliPayload) break;
    }
  }
  return { title: document.title, url: location.href, sources: sources.slice(0, 100), xVideos, xPayloads, biliPayload };
}
