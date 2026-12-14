import { classifyMedia, makeCandidate, mediaFromResponse, networkOrigins, outputFilename, parseHttpUrl } from "./media.js";
import { scanPageMedia } from "./scan.js";
import { changeStorage, storageValue } from "./store.js";
import {
  cancelDownload, changeStreamJob, listDownloadHistory, listJobs, onDownloadChanged, showDownload,
  showHistoryDownload, startDownload,
} from "./jobs.js";
import { isXPage, xPosterId, xVideoOrigin } from "./x-media.js";
import { embeddedXMedia, publicXMedia, xStatus } from "./x-post.js";
import { bilibiliCandidates } from "./bilibili.js";

const pageKey = tabId => `tabMedia:${tabId}`;
const maxCandidates = 100;
const xLookups = new Set();

function newPage(tab, url = tab.url) {
  return {
    generation: crypto.randomUUID(),
    title: tab.title || "",
    url: url || "",
    candidates: [],
  };
}

function mergeCandidates(existing, additions) {
  if (!additions.length) return existing;
  const keyFor = item => item.xMediaId || item.tracks ? item.id : item.url;
  const items = new Map(existing.map(item => [keyFor(item), item]));
  let changed = false;
  for (const item of additions) {
    const key = keyFor(item);
    const before = items.get(key);
    if (!before) {
      if (items.size < maxCandidates) {
        items.set(key, item);
        changed = true;
      }
      continue;
    }
    // A MIME-confirmed playlist wins over an extensionless element initially identified as video.
    if (before.kind !== item.kind) {
      if (before.kind === "direct") {
        items.set(key, item);
        changed = true;
      }
      continue;
    }
    const page = item.source === "page" ? item : before;
    const specific = item.extension && !before.extension ? item : before;
    const merged = {
      ...before, ...item,
      extension: specific.extension, format: specific.format, filename: specific.filename,
      title: page.title, source: page.source,
    };
    if (Object.keys(merged).some(key => before[key] !== merged[key])) {
      items.set(key, merged);
      changed = true;
    }
  }
  return changed ? [...items.values()] : existing;
}

function withXVideoDetails(candidates, videos) {
  if (!videos) return candidates;
  return candidates.map(item => {
    const info = videos[item.xMediaId];
    if (!info) return item;
    const { title, width, height, duration, primary } = info;
    return {
      ...item, title, filename: outputFilename(title, item.extension),
      width: width || item.width, height: height || item.height, duration: duration || item.duration,
      primary: primary || item.primary,
    };
  }).sort((left, right) => Number(!!right.primary) - Number(!!left.primary));
}

async function stateFor(tabId) {
  const [tab, stored, networkEnabled, xVideoAllowed, jobs] = await Promise.all([
    chrome.tabs.get(tabId),
    storageValue(pageKey(tabId)),
    chrome.permissions.contains({ origins: networkOrigins }),
    chrome.permissions.contains({ origins: [xVideoOrigin] }),
    listJobs(tabId),
  ]);
  const address = tab.url || stored?.url || "";
  const url = parseHttpUrl(address);
  const stale = stored?.url && tab.url && !sameDocumentAddress(stored.url, tab.url);
  return {
    tabId,
    title: tab.title || (!stale ? stored?.title : "") || "",
    url: url?.href || "",
    host: url?.host || "",
    canScan: !address || !!url,
    scanError: !stale ? stored?.scanError : undefined,
    networkEnabled,
    xVideoAllowed,
    candidates: stale ? [] : withXVideoDetails(stored?.candidates || [], stored?.xVideos),
    jobs,
  };
}

function sameDocumentAddress(first, second) {
  return first.split("#", 1)[0] === second.split("#", 1)[0];
}

async function scanTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && !parseHttpUrl(tab.url)) return stateFor(tabId);
  const key = pageKey(tabId);
  const initial = await changeStorage(key, current => {
    if (!current || (tab.url && current.url && !sameDocumentAddress(tab.url, current.url))) {
      return newPage(tab);
    }
    if (!current.url && tab.url) return { ...current, title: tab.title || current.title, url: tab.url };
    return current;
  });

  let results;
  let scanError;
  const expanded = await chrome.permissions.contains({ origins: networkOrigins });
  if (expanded) {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true }, func: scanPageMedia,
    }).catch(() => undefined);
  }
  if (!results?.some(frame => frame.frameId === 0 && frame.result)) {
    try {
      results = await chrome.scripting.executeScript({ target: { tabId }, func: scanPageMedia });
    } catch {
      scanError = expanded
        ? "浏览器限制访问这个页面。请切到普通网页后刷新识别。"
        : "请在当前网页点击浏览器工具栏里的「片流」，再刷新识别。";
    }
  }

  const frame = results?.find(item => item.frameId === 0)?.result;
  const additions = (results || []).flatMap(item => (item.result?.sources || []).map(source => {
    const media = classifyMedia(source.url, source);
    return media ? makeCandidate(media, { ...source, source: "page" }) : null;
  })).filter(Boolean);
  const xVideos = isXPage(parseHttpUrl(frame?.url))
    ? Object.fromEntries((frame.xVideos || []).map(({ poster, ...info }) => [xPosterId(poster), info]).filter(([id]) => id))
    : undefined;
  const status = xStatus(parseHttpUrl(frame?.url || tab.url));
  if (status) additions.push(...embeddedXMedia(frame?.xPayloads || [], status.id, frame?.title || tab.title));
  additions.push(...bilibiliCandidates(frame?.biliPayload, frame?.url, frame?.title || tab.title));

  const updated = await changeStorage(key, current => {
    if (!current || current.generation !== initial.generation) return current;
    return {
      ...current, title: frame?.title || tab.title || current.title,
      url: frame?.url || tab.url || current.url,
      scanError, xVideos, candidates: mergeCandidates(current.candidates, additions),
    };
  });
  if (status && updated?.generation === initial.generation
    && !withXVideoDetails(updated.candidates, xVideos).some(item => item.primary)) {
    void lookUpXPost(key, updated, status).catch(() => {});
  }
  return stateFor(tabId);
}

async function lookUpXPost(key, page, status) {
  if (xLookups.has(page.generation) || Date.now() - (page.xLookupAt || 0) < 30_000) return;
  xLookups.add(page.generation);
  try {
    const additions = await publicXMedia(status, page.title).catch(() => []);
    await changeStorage(key, current => {
      if (current?.generation !== page.generation) return current;
      return { ...current, xLookupAt: Date.now(), candidates: mergeCandidates(current.candidates, additions) };
    });
  } finally {
    xLookups.delete(page.generation);
  }
}

async function recordXPlaylists(tabId, urls, observedAddress) {
  const tab = await chrome.tabs.get(tabId);
  const address = tab.pendingUrl || tab.url;
  if (!isXPage(parseHttpUrl(address)) || (observedAddress && !sameDocumentAddress(address, observedAddress))) return;
  const additions = urls.slice(0, 100).map(url => classifyMedia(url)).filter(media => media?.xMediaId)
    .map(media => makeCandidate(media, { source: "network", title: tab.title }));
  if (!additions.length) return;
  await changeStorage(pageKey(tabId), current => {
    const page = current?.url && sameDocumentAddress(current.url, address) ? current : newPage(tab, address);
    const candidates = mergeCandidates(page.candidates, additions);
    return page === current && candidates === page.candidates ? current : { ...page, candidates };
  });
}

async function onMediaResponse(details) {
  const initiator = parseHttpUrl(details.initiator);
  if (details.tabId < 0 || !initiator) return;
  if (isXPage(initiator) && ((details.statusCode >= 200 && details.statusCode < 300) || details.statusCode === 304)
    && classifyMedia(details.url)?.xMediaId) {
    return recordXPlaylists(details.tabId, [details.url]);
  }
  const key = pageKey(details.tabId);
  const candidate = mediaFromResponse(details);
  if (!candidate) return;
  const page = await storageValue(key);
  let initial = page;
  // After the user enables enhanced detection, keep manifests from the active tab even before opening the panel.
  if (!initial && candidate.kind !== "direct") {
    if (!await chrome.permissions.contains({ origins: networkOrigins })) return;
    const tab = await chrome.tabs.get(details.tabId);
    if (!tab.active || !parseHttpUrl(tab.url)) return;
    initial = newPage(tab);
  }
  if (!initial) return;
  if (candidate.kind !== "direct" && initial.title) {
    candidate.title = initial.title.trim().slice(0, 150);
    candidate.filename = outputFilename(candidate.title, candidate.extension);
  }
  await changeStorage(key, current => {
    const target = current || (page ? null : initial);
    if (!target || (page && target.generation !== page.generation)) return current;
    // A response from a previous top-level origin can arrive after navigation.
    if (details.frameId === 0 && target.url && parseHttpUrl(target.url)?.origin !== initiator.origin) {
      return current;
    }
    const candidates = mergeCandidates(target.candidates, [candidate]);
    return target === current && candidates === target.candidates ? current : { ...target, candidates };
  });
}

async function handle(message, sender) {
  if (message.type === "X_PLAYLISTS") {
    if (sender.frameId === 0 && Number.isInteger(sender.tab?.id) && isXPage(parseHttpUrl(sender.url))
      && typeof message.address === "string" && Array.isArray(message.urls)) {
      await recordXPlaylists(sender.tab.id, message.urls, message.address);
    }
    return { ok: true };
  }
  if (message.type.startsWith("STREAM_")) {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) return { ok: false };
    return changeStreamJob(message);
  }
  if (message.type === "GET_DOWNLOAD_HISTORY") {
    return { ok: true, history: await listDownloadHistory(message.limit) };
  }
  if (message.type === "SHOW_HISTORY_DOWNLOAD") {
    await showHistoryDownload(message.id);
    return { ok: true };
  }
  const { tabId } = message;
  if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, error: "找不到当前网页。" };

  switch (message.type) {
    case "GET_STATE":
      return { ok: true, state: await stateFor(tabId) };
    case "SCAN_TAB":
      return { ok: true, state: await scanTab(tabId) };
    case "START_DOWNLOAD": {
      // Only a candidate still associated with this tab can launch a download.
      const state = await stateFor(tabId);
      const candidate = state.candidates.find(item => item.id === message.candidateId);
      if (!candidate) return { ok: false, error: "该资源已离开当前页。请重新识别后再下载。" };
      const quality = /^(?:\d{3,4}|best)$/.test(message.quality || "") ? message.quality : "best";
      return { ok: true, job: await startDownload(tabId, candidate, quality) };
    }
    case "CANCEL_DOWNLOAD":
      return { ok: true, job: await cancelDownload(tabId, message.jobId) };
    case "SHOW_DOWNLOAD":
      await showDownload(tabId, message.jobId);
      return { ok: true };
    default:
      return { ok: false, error: "暂不支持此操作。" };
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "background" || sender.id !== chrome.runtime.id || typeof message.type !== "string") return;
  handle(message, sender).then(respond, error => {
    respond({ ok: false, error: error?.message || "片流未能完成操作。请重试。" });
  });
  return true;
});

const mediaListener = details => { void onMediaResponse(details).catch(() => {}); };

function listenForMedia() {
  const event = chrome.webRequest.onHeadersReceived;
  event.removeListener(mediaListener);
  event.addListener(
    mediaListener,
    { urls: networkOrigins, types: ["media", "xmlhttprequest", "sub_frame", "other"] },
    ["responseHeaders"],
  );
}

listenForMedia();
chrome.permissions.onAdded.addListener(permissions => {
  if (permissions.origins?.length) listenForMedia();
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== "loading" && !change.url) return;
  void changeStorage(pageKey(tabId), current => {
    if (!current) return current;
    const updatedUrl = change.url || tab.url;
    if (change.status !== "loading" && updatedUrl && sameDocumentAddress(current.url, updatedUrl)) return current;
    return newPage(tab, updatedUrl);
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  void changeStorage(pageKey(tabId), () => undefined).catch(() => {});
});

chrome.permissions.onRemoved.addListener(() => {
  void Promise.all([chrome.storage.session.get(null), chrome.permissions.contains({ origins: [xVideoOrigin] })])
    .then(([items, xVideoAllowed]) => Promise.all(Object.keys(items).filter(key => key.startsWith("tabMedia:")).map(key => {
      return changeStorage(key, page => page && {
        ...page, generation: crypto.randomUUID(),
        candidates: page.candidates.filter(item => item.source === "page" || (item.xMediaId && xVideoAllowed)),
      });
    }))).catch(() => {});
});

chrome.downloads.onChanged.addListener(delta => { void onDownloadChanged(delta).catch(() => {}); });

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
});

chrome.action.onClicked.addListener(tab => {
  if (!Number.isInteger(tab.id)) return;
  // The action event grants activeTab. Open the panel synchronously in that user gesture.
  void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  void scanTab(tab.id).catch(() => {});
});
