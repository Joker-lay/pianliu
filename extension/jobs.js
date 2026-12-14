import { networkOrigins, outputFilename } from "./media.js";
import { changeStorage, storageValue } from "./store.js";
import { xVideoOrigin } from "./x-media.js";

const key = "downloadJobs";
const finished = new Set(["complete", "canceled", "error"]);
const streams = new Set(["hls", "dash"]);
let openingOffscreen;

async function readJob(id) {
  return (await storageValue(key) || {})[id];
}

async function editJob(id, change) {
  let updated;
  await changeStorage(key, current => {
    if (!current?.[id]) return current;
    updated = change(current[id]);
    return updated === current[id] ? current : { ...current, [id]: updated };
  });
  return updated;
}

function patchActive(id, patch) {
  return editJob(id, job => finished.has(job.state) ? job : { ...job, ...patch });
}

function sendOffscreen(type, data) {
  return chrome.runtime.sendMessage({ target: "offscreen", type, ...data });
}

async function ensureOffscreen() {
  if (!openingOffscreen) {
    openingOffscreen = (async () => {
      const url = chrome.runtime.getURL("offscreen.html");
      const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [url] });
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["BLOBS"],
          justification: "在本机逐片封装视频并持有临时下载文件，直到 Chrome 下载完成。",
        });
      }
    })().finally(() => { openingOffscreen = undefined; });
  }
  await openingOffscreen;
}

async function releaseArtifact(job) {
  if (!streams.has(job?.kind)) return;
  await sendOffscreen("STREAM_RELEASE", { jobId: job.id }).catch(() => {});
}

function downloadError(code) {
  const descriptions = {
    NETWORK_FAILED: "读取视频时连接失败。请检查网络后重试。",
    NETWORK_TIMEOUT: "视频连接超时。请重新播放视频后重试。",
    NETWORK_DISCONNECTED: "网络已断开。请恢复连接后重试。",
    SERVER_UNAUTHORIZED: "站点要求登录。请在网页确认登录后重新识别。",
    SERVER_FORBIDDEN: "站点拒绝下载。链接可能已过期，请重新播放视频后重试。",
    SERVER_BAD_CONTENT: "站点没有返回有效的视频文件。",
    FILE_NO_SPACE: "磁盘空间不足，请释放空间后重试。",
    FILE_BLOCKED: "浏览器阻止了此文件的保存，请查看下载记录。",
    FILE_ACCESS_DENIED: "浏览器无法写入下载目录，请检查目录权限。",
  };
  return descriptions[code] || "浏览器中断了下载，请查看浏览器下载记录。";
}

function downloadState(item) {
  if (item.state === "complete") return "complete";
  if (item.state === "interrupted") return item.error === "USER_CANCELED" ? "canceled" : "error";
  return "downloading";
}

async function syncBrowserDownload(job, item) {
  if (!item) return job;
  const state = downloadState(item);
  const totalBytes = item.totalBytes > 0 ? item.totalBytes : job.totalBytes;
  const receivedBytes = state === "complete" ? (totalBytes || item.bytesReceived) : item.bytesReceived;
  const patch = {
    state, totalBytes, receivedBytes,
    error: state === "error" ? downloadError(item.error) : undefined,
  };
  const updated = await editJob(job.id, current => {
    // Ignore a late browser event from a transfer canceled by the panel.
    if (finished.has(current.state)) return current;
    if (Object.entries(patch).every(([name, value]) => current[name] === value)) return current;
    return { ...current, ...patch };
  });
  if (finished.has(updated?.state)) await releaseArtifact(updated);
  return updated || job;
}

async function handToBrowser(job, url, filename, artifactBytes) {
  const options = { url, conflictAction: "uniquify", saveAs: false };
  if (filename) options.filename = filename;
  const downloadId = await chrome.downloads.download(options);
  const updated = await patchActive(job.id, {
    downloadId, state: "downloading", merging: false, filename: filename || job.filename,
    ...(artifactBytes > 0 ? { totalBytes: artifactBytes } : {}),
  });
  if (!updated || updated.state === "canceled") {
    await chrome.downloads.cancel(downloadId).catch(() => {});
    await releaseArtifact(job);
    return updated;
  }
  const [item] = await chrome.downloads.search({ id: downloadId });
  return syncBrowserDownload(updated, item);
}

export async function startDownload(tabId, candidate, quality) {
  const origins = candidate.xMediaId ? [xVideoOrigin] : networkOrigins;
  if (streams.has(candidate.kind) && !await chrome.permissions.contains({ origins })) {
    throw new Error("请先启用跨站检测，授权读取播放清单与分片。");
  }

  let created = false;
  let job;
  await changeStorage(key, value => {
    const current = Object.values(value || {});
    job = current.find(item => item.tabId === tabId && item.candidateId === candidate.id && !finished.has(item.state));
    if (job) return value;
    created = true;
    job = {
      id: crypto.randomUUID(), tabId, candidateId: candidate.id, kind: candidate.kind,
      filename: streams.has(candidate.kind) ? outputFilename(candidate.filename, "mp4") : candidate.filename,
      state: "preparing", receivedBytes: 0, totalBytes: candidate.bytes || 0, createdAt: Date.now(),
    };
    const retained = current.filter(item => finished.has(item.state)).sort((first, second) => second.createdAt - first.createdAt);
    const jobs = [...current.filter(item => !finished.has(item.state)), ...retained.slice(0, 29), job];
    return Object.fromEntries(jobs.map(item => [item.id, item]));
  });
  if (!created) return job;

  try {
    if (candidate.kind === "direct") {
      return await handToBrowser(job, candidate.url, candidate.extension ? candidate.filename : undefined);
    }

    await ensureOffscreen();
    if ((await readJob(job.id))?.state === "canceled") return readJob(job.id);
    const response = await sendOffscreen("STREAM_START", {
      jobId: job.id, url: candidate.url, kind: candidate.kind, quality, tracks: candidate.tracks,
    });
    if (!response?.ok) throw new Error("视频处理页面未能启动。");
    // Cancellation may have arrived while the offscreen document was starting.
    const current = await readJob(job.id);
    if (current?.state === "canceled") {
      await sendOffscreen("STREAM_CANCEL", { jobId: job.id }).catch(() => {});
    }
    return current || job;
  } catch {
    return patchActive(job.id, {
      state: "error", error: "未能启动下载。请确认视频仍可播放，并重新识别后重试。",
    });
  }
}

export async function changeStreamJob(message) {
  const job = await readJob(message.jobId);
  if (!job || !streams.has(job.kind) || finished.has(job.state)) return { ok: false };
  if (message.type === "STREAM_PROGRESS") {
    if (job.downloadId || job.state === "saving") return { ok: true };
    const { completedSegments, totalSegments, receivedBytes, merging } = message.progress;
    await editJob(job.id, current => {
      if (finished.has(current.state) || current.state === "saving" || current.downloadId) return current;
      if (completedSegments < (current.completedSegments || 0)) return current;
      if (current.merging && !merging) return current;
      return { ...current, state: "downloading", completedSegments, totalSegments, receivedBytes, merging };
    });
    return { ok: true };
  }
  if (message.type === "STREAM_ERROR") {
    await patchActive(job.id, { state: "error", error: message.error || "无法读取视频分片。" });
    return { ok: true };
  }
  if (message.type === "STREAM_READY") {
    const expectedOrigin = `blob:${chrome.runtime.getURL("")}`;
    if (typeof message.blobUrl !== "string" || !message.blobUrl.startsWith(expectedOrigin)) return { ok: false };
    const filename = outputFilename(job.filename, message.extension === "ts" ? "ts" : "mp4");
    const queued = await patchActive(job.id, { state: "saving", merging: false, filename });
    if (!queued || finished.has(queued.state)) return { ok: false };
    try {
      const saved = await handToBrowser(queued, message.blobUrl, filename, message.bytes);
      return { ok: Boolean(saved && saved.state !== "canceled") };
    } catch {
      await patchActive(job.id, { state: "error", error: "视频处理完成，但浏览器未能保存文件。请检查下载目录和磁盘空间。" });
      return { ok: false };
    }
  }
  return { ok: false };
}

export async function listJobs(tabId) {
  const jobs = Object.values(await storageValue(key) || {}).filter(job => job.tabId === tabId);
  const refreshed = await Promise.all(jobs.map(async job => {
    if (!job.downloadId || finished.has(job.state)) return job;
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    return syncBrowserDownload(job, item);
  }));
  return refreshed.sort((first, second) => second.createdAt - first.createdAt);
}

export async function onDownloadChanged({ id }) {
  const job = Object.values(await storageValue(key) || {}).find(item => item.downloadId === id);
  if (!job || finished.has(job.state)) return;
  const [item] = await chrome.downloads.search({ id });
  await syncBrowserDownload(job, item);
}

export async function cancelDownload(tabId, jobId) {
  const job = await readJob(jobId);
  if (!job || job.tabId !== tabId) throw new Error("找不到该下载任务。");
  if (finished.has(job.state)) return job;
  if (job.downloadId) {
    await chrome.downloads.cancel(job.downloadId);
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    if (item?.state === "complete") return syncBrowserDownload(job, item);
  }
  const updated = await patchActive(job.id, { state: "canceled" });
  if (streams.has(job.kind) && !job.downloadId) {
    await sendOffscreen("STREAM_CANCEL", { jobId: job.id }).catch(() => {});
  }
  await releaseArtifact(updated);
  return updated;
}

export async function showDownload(tabId, jobId) {
  const job = await readJob(jobId);
  if (job?.tabId !== tabId || !job.downloadId || job.state !== "complete") {
    throw new Error("下载文件还未就绪。");
  }
  await chrome.downloads.show(job.downloadId);
}

function isPianliuDownload(item) {
  return item && (item.byExtensionId === chrome.runtime.id
    || item.byExtensionName === chrome.runtime.getManifest().name);
}

function downloadPath(item) {
  const path = item.filename;
  const slash = path.lastIndexOf("/");
  const separator = path.startsWith("/") ? slash : Math.max(slash, path.lastIndexOf("\\"));
  return {
    filename: path.slice(separator + 1) || "网页视频",
    folder: item.state === "complete" && separator >= 0 ? path.slice(0, separator + 1) : undefined,
  };
}

function folderUrl(folder) {
  const encode = parts => parts.map(encodeURIComponent).join("/");
  if (folder.startsWith("/")) return `file://${encode(folder.split("/"))}`;

  const [drive, ...segments] = folder.split(/[/\\]/);
  if (/^[a-z]:$/i.test(drive)) return `file:///${drive}/${encode(segments)}`;
  if (folder.startsWith("\\\\")) {
    const [, host, ...path] = segments;
    const url = new URL("file:///");
    url.hostname = host;
    if (url.hostname) {
      url.pathname = `/${encode(path)}`;
      return url.href;
    }
  }
}

export async function listDownloadHistory(limit) {
  const count = Number.isSafeInteger(limit) && limit > 0 ? limit : 30;
  // The browser persists these records, including downloads made before this feature was added.
  const [downloads, fileAccess] = await Promise.all([
    chrome.downloads.search({ limit: 0, orderBy: ["-startTime"] }),
    chrome.extension.isAllowedFileSchemeAccess(),
  ]);
  const history = downloads.filter(isPianliuDownload);
  return {
    fileAccess,
    total: history.length,
    items: history.slice(0, count).map(item => ({
      id: item.id,
      ...downloadPath(item),
      date: item.startTime,
      bytes: item.fileSize > 0 ? item.fileSize : item.bytesReceived,
      state: downloadState(item),
      exists: item.exists,
    })),
  };
}

export async function showHistoryDownload(id) {
  if (!Number.isInteger(id) || id < 0) throw new Error("找不到这条下载记录。");
  const [item] = await chrome.downloads.search({ id });
  if (!isPianliuDownload(item) || item.state !== "complete") throw new Error("找不到已完成的下载文件。");
  if (item.exists) {
    await chrome.downloads.show(item.id);
    return;
  }
  // The native reveal cannot locate an item whose original file is gone.
  const { folder } = downloadPath(item);
  const url = folder && folderUrl(folder);
  if (!url || !await chrome.extension.isAllowedFileSchemeAccess()) {
    throw new Error("请复制文件夹路径，在文件管理器中打开。");
  }
  await chrome.tabs.create({ url });
}
