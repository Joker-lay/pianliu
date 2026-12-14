import { planHls, writeHls } from "./hls/index.js";
import { planDash } from "./dash.js";

const active = new Map();
const spoolName = "hls-downloads";

function notify(type, jobId, payload = {}) {
  return chrome.runtime.sendMessage({ target: "background", type, jobId, ...payload });
}

async function spoolDirectory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(spoolName, { create: true });
}

async function release(job) {
  if (!job || job.released) return;
  job.released = true;
  if (job.blobUrl) URL.revokeObjectURL(job.blobUrl);
  if (job.directory) await job.directory.removeEntry(job.id).catch(() => {});
  active.delete(job.id);
}

async function stageTrack(job, name, copy) {
  job.scratch ||= await job.directory.getDirectoryHandle(`${job.id}.tracks`, { create: true });
  const handle = await job.scratch.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    await copy(bytes => writer.write(bytes));
    await writer.close();
    return await handle.getFile();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

async function prepare(message, job) {
  const signal = job.controller.signal;
  let writer;
  let handedOff = false;
  try {
    const makePlan = message.kind === "dash" ? planDash : planHls;
    const plan = await makePlan(message.url, { signal, quality: message.quality, tracks: message.tracks });
    signal.throwIfAborted();
    job.directory = await spoolDirectory();
    const handle = await job.directory.getFileHandle(job.id, { create: true });
    writer = await handle.createWritable();
    let lastAt = 0;
    await writeHls(plan, {
      signal,
      stageTrack: (name, copy) => stageTrack(job, name, copy),
      write: async (bytes, position) => {
        signal.throwIfAborted();
        await writer.write(position === undefined ? bytes : { type: "write", position, data: bytes });
      },
      onProgress: progress => {
        const now = performance.now();
        if (now - lastAt < 200 && progress.completedSegments !== progress.totalSegments) return;
        lastAt = now;
        notify("STREAM_PROGRESS", job.id, { progress }).catch(() => {});
      },
    });
    signal.throwIfAborted();
    await writer.close();
    writer = undefined;
    signal.throwIfAborted();
    const file = await handle.getFile();
    if (!file.size) throw new Error("分片没有生成有效的视频文件。");
    job.blobUrl = URL.createObjectURL(file.slice(0, file.size, plan.mimeType));
    job.fileReady = true;
    const response = await notify("STREAM_READY", job.id, {
      blobUrl: job.blobUrl, extension: plan.extension, bytes: file.size,
    });
    handedOff = response?.ok === true;
  } catch (error) {
    if (!signal.aborted) {
      const message = error?.name === "QuotaExceededError"
        ? "浏览器的临时存储空间不足。请释放空间后重试。"
        : error?.message || "处理分片视频时发生错误。";
      await notify("STREAM_ERROR", job.id, { error: message }).catch(() => {});
    }
  } finally {
    if (writer) await writer.abort().catch(() => {});
    if (job.scratch) await job.directory.removeEntry(`${job.id}.tracks`, { recursive: true }).catch(() => {});
    if (!handedOff) await release(job);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== "offscreen" || sender.id !== chrome.runtime.id) return;
  if (message.type === "STREAM_START") {
    if (typeof message.jobId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.jobId)) {
      respond({ ok: false });
      return;
    }
    if (!active.has(message.jobId)) {
      const job = { id: message.jobId, controller: new AbortController() };
      active.set(job.id, job);
      void prepare(message, job);
    }
    respond({ ok: true });
  }
  if (message.type === "STREAM_CANCEL" || message.type === "STREAM_RELEASE") {
    const job = active.get(message.jobId);
    if (job) {
      job.controller.abort();
      if (job.fileReady) void release(job);
    }
    respond({ ok: true });
  }
});

// A closed browser can leave an unclaimed temporary file. Clean older exports on startup.
async function cleanSpool() {
  const directory = await spoolDirectory();
  const deadline = Date.now() - 24 * 60 * 60 * 1000;
  for await (const entry of directory.values()) {
    if (entry.kind === "directory" && entry.name.endsWith(".tracks") && !active.has(entry.name.slice(0, -7))) {
      await directory.removeEntry(entry.name, { recursive: true }).catch(() => {});
      continue;
    }
    if (entry.kind !== "file" || active.has(entry.name)) continue;
    const file = await entry.getFile().catch(() => null);
    if (file && file.lastModified < deadline && !active.has(entry.name)) {
      await directory.removeEntry(entry.name).catch(() => {});
    }
  }
}
void cleanSpool().catch(() => {});
