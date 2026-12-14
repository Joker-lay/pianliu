const origins = ["http://*/*", "https://*/*"];

const elements = {
  pageTitle: document.querySelector("#page-title"),
  pageHost: document.querySelector("#page-host"),
  scan: document.querySelector("#scan-button"),
  scanLabel: document.querySelector("#scan-label"),
  feedback: document.querySelector("#feedback"),
  mediaCount: document.querySelector("#media-count"),
  empty: document.querySelector("#empty"),
  emptyTitle: document.querySelector("#empty-title"),
  emptyDetail: document.querySelector("#empty-detail"),
  candidateList: document.querySelector("#candidate-list"),
  jobs: document.querySelector("#jobs"),
  jobCount: document.querySelector("#job-count"),
  jobList: document.querySelector("#job-list"),
  network: document.querySelector("#network-toggle"),
  networkDetail: document.querySelector("#network-detail"),
  networkFooter: document.querySelector("#network-footer"),
  scanTab: document.querySelector("#scan-tab"),
  scanView: document.querySelector("#scan-view"),
  historyTab: document.querySelector("#history-tab"),
  historyView: document.querySelector("#history-view"),
  historyRefresh: document.querySelector("#history-refresh"),
  historyFolder: document.querySelector("#history-folder"),
  historyCount: document.querySelector("#history-count"),
  historyMessage: document.querySelector("#history-message"),
  historyList: document.querySelector("#history-list"),
  historyMore: document.querySelector("#history-more"),
};

const jobLabels = {
  preparing: "正在准备",
  downloading: "正在下载",
  saving: "正在保存",
  complete: "已完成",
  canceled: "已取消",
  error: "下载失败",
};

const activeStates = new Set(["preparing", "downloading", "saving"]);
const pendingStarts = new Map();
const pendingCancels = new Map();
const selectedQualities = new Map();
const historyPageSize = 30;
const historyDates = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

let target;
let state;
let initialized = false;
let version = 0;
let targetRequest = 0;
let stateRequest = 0;
let scanning;
let reading;
let refreshQueued = false;
let refreshTimer;
let permissionBusy = false;
let notice;
let noticeTimer;
let candidateSignature;
let jobSignature;
let historyOpen = false;
let historyReading = false;
let historyQueued = false;
let historyLimit = historyPageSize;
let historyFollowup;
let historyData;
let renderedHistory;
let historyError;
let historyNotice;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, action) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function isWebTab(tab) {
  const url = tab?.pendingUrl || tab?.url;
  // Without access to a tab, Chrome may omit its URL before an action click.
  return Number.isInteger(tab?.id) && (!url || /^https?:\/\//i.test(url));
}

function hostFromTab(tab) {
  const url = tab?.url || tab?.pendingUrl;
  return /^https?:\/\//i.test(url || "") ? new URL(url).host : "";
}

async function findTargetTab() {
  const panelTab = await chrome.tabs.getCurrent();
  if (!panelTab) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return activeTab;
  }

  // The panel can also be opened as an extension page. In that case,
  // keep pointing to the recent website in the panel page's window.
  const tabs = await chrome.tabs.query({ windowId: panelTab.windowId });
  return tabs
    .filter((tab) => tab.id !== panelTab.id && isWebTab(tab))
    .sort((left, right) => Number(right.active) - Number(left.active) ||
      (right.lastAccessed || 0) - (left.lastAccessed || 0))[0];
}

function setTarget(tab, reset = false) {
  if (reset || target?.id !== tab?.id) {
    version += 1;
    state = undefined;
    notice = undefined;
    selectedQualities.clear();
  }
  target = tab;
  render();
}

async function updateTarget(scan = false) {
  const request = ++targetRequest;
  try {
    const next = await findTargetTab();
    if (request !== targetRequest) return;

    const targetChanged = target?.id !== next?.id;
    initialized = true;
    setTarget(next);
    if (!isWebTab(next)) return;
    if (scan || targetChanged) await scanTarget();
    else queueRefresh();
  } catch (error) {
    if (request !== targetRequest) return;
    initialized = true;
    setNotice(error.message || "暂时无法读取当前网页。", "error");
  }
}

async function callBackground(type, tabId, fields = {}) {
  const reply = await chrome.runtime.sendMessage({
    target: "background",
    type,
    tabId,
    ...fields,
  });
  if (!reply?.ok) throw new Error(reply?.error || "暂时无法连接片流，请重试。");
  return reply;
}

function queueRefresh() {
  if (reading !== undefined || scanning !== undefined) {
    refreshQueued = true;
    return;
  }
  if (refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshState();
  }, 100);
}

function flushRefresh() {
  if (refreshQueued) {
    refreshQueued = false;
    queueRefresh();
  }
}

async function refreshState() {
  if (!isWebTab(target)) return;
  if (reading !== undefined || scanning !== undefined) {
    refreshQueued = true;
    return;
  }
  const context = version;
  const request = ++stateRequest;
  reading = context;
  try {
    const reply = await callBackground("GET_STATE", target.id);
    if (context === version && request === stateRequest) {
      state = reply.state;
      render();
    }
  } catch (error) {
    if (context === version && request === stateRequest && !state) setNotice(error.message, "error");
  } finally {
    reading = undefined;
    flushRefresh();
  }
}

async function scanTarget() {
  if (!isWebTab(target) || scanning === version) return;
  const context = version;
  const request = ++stateRequest;
  scanning = context;
  render();
  try {
    const reply = await callBackground("SCAN_TAB", target.id);
    if (context === version && request === stateRequest) state = reply.state;
  } catch (error) {
    if (context === version) setNotice(error.message, "error");
  } finally {
    if (scanning === context) scanning = undefined;
    if (context === version) render();
    flushRefresh();
  }
}

function setNotice(text, tone, persist = tone === "error") {
  clearTimeout(noticeTimer);
  notice = { text, tone };
  render();
  if (!persist) {
    noticeTimer = setTimeout(() => {
      notice = undefined;
      render();
    }, 4400);
  }
}

function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let index = 0;
  let amount = bytes / 1024;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${units[index]}`;
}

function renderPage() {
  const eligible = isWebTab(target) && state?.canScan !== false;
  const busy = scanning === version;
  const host = eligible ? state?.host || hostFromTab(target) : "";
  const title = eligible ? state?.title || target?.title || host : "";

  elements.pageTitle.textContent = title || (!initialized ? "正在读取网页" :
    eligible ? "当前标签页" : "没有可扫描的网页");
  elements.pageTitle.title = title;
  elements.pageHost.textContent = host;
  elements.pageHost.hidden = !host || host === title;
  elements.scan.disabled = !eligible || busy;
  elements.scan.setAttribute("aria-busy", String(busy));
  elements.scanLabel.textContent = busy ? "扫描中" : "重新扫描";

  const networkEnabled = Boolean(state?.networkEnabled);
  elements.network.disabled = !eligible || permissionBusy;
  elements.network.setAttribute("aria-checked", String(networkEnabled));
  elements.networkDetail.textContent = networkEnabled
    ? "已允许识别第三方站点的视频"
    : "识别从第三方站点加载的视频";
}

function emptyMessage() {
  if (!initialized || scanning === version) {
    return ["正在检测视频", "正在查看当前网页。"];
  }
  if (!isWebTab(target) || state?.canScan === false) {
    return ["打开网页后开始", "切换到含有视频的网页，再点击浏览器工具栏里的片流图标。"];
  }
  if (state?.scanError) return ["暂时无法读取页面", state.scanError];
  if (["x.com", "twitter.com"].includes(state?.host)) {
    return ["暂未检测到 X 视频", "刷新帖子并播放视频，片流会继续查找播放列表。"];
  }
  return state?.networkEnabled
    ? ["暂未检测到视频", "试着播放视频。如果视频已经加载，请刷新网页后再播放。"]
    : ["暂未检测到视频", "试着播放视频再重新扫描。跨站加载的视频可开启增强检测。"];
}

function qualitySelect(candidate, disabled) {
  const select = element("select", "quality-select");
  select.setAttribute("aria-label", "下载清晰度");
  select.dataset.control = "quality";
  select.disabled = disabled;
  const heights = candidate.qualities?.length ? candidate.qualities : [2160, 1080, 720, 480];
  const options = [
    ["best", "最高可用"],
    ...heights.map(height => [String(height), `优先 ${height}p`]),
  ];
  for (const [value, label] of options) {
    const option = element("option", "", label);
    option.value = value;
    select.append(option);
  }
  select.value = selectedQualities.get(candidate.id) || "best";
  select.addEventListener("change", () => selectedQualities.set(candidate.id, select.value));
  return select;
}

function videoDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function candidateRow(candidate, busy) {
  const row = element("li", "candidate");
  row.dataset.testid = "candidate";
  row.dataset.key = candidate.id;
  row.dataset.kind = candidate.kind;

  const label = candidate.format || { hls: "HLS", dash: "DASH" }[candidate.kind] || "视频";
  const heading = element("div", "candidate-head");
  const name = candidate.title || candidate.filename || "网页视频";
  const title = element("h3", "candidate-title", name);
  title.title = name;
  heading.append(element("span", "format-label", label.toUpperCase()), title);

  const resolution = candidate.width && candidate.height
    ? `${candidate.width} × ${candidate.height}`
    : candidate.height ? `${candidate.height}p` : "";
  const details = [
    candidate.xMediaId ? "" : resolution,
    videoDuration(candidate.duration),
    fileSize(candidate.bytes),
    candidate.source === "network" ? "网络检测" : "网页播放器",
  ].filter(Boolean);

  const actions = element("div", "candidate-actions");
  if (candidate.kind === "dash" && !candidate.tracks) {
    const copy = button("text-action", "复制链接", () => copyLink(candidate.url));
    copy.dataset.control = "copy";
    copy.dataset.testid = "copy-link";
    actions.append(copy);
  }
  if (candidate.kind !== "direct") actions.append(qualitySelect(candidate, busy));
  const download = button("primary-action", busy ? "下载中" : "下载", () => startDownload(candidate));
  download.disabled = busy;
  download.dataset.control = "download";
  download.dataset.testid = "download";
  const icon = element("span", "download-icon");
  icon.setAttribute("aria-hidden", "true");
  download.prepend(icon);
  actions.append(download);

  row.append(heading, element("p", "candidate-detail", details.join(" · ")), actions);
  return row;
}

function replaceRows(list, rows) {
  const focused = document.activeElement;
  const row = list.contains(focused) ? focused.closest("[data-key]") : null;
  list.replaceChildren(...rows);
  if (row && focused.dataset.control) {
    const replacement = rows.find((node) => node.dataset.key === row.dataset.key);
    replacement?.querySelector(`[data-control="${focused.dataset.control}"]`)
      ?.focus({ preventScroll: true });
  }
}

function renderCandidates(candidates, jobs) {
  const count = `${candidates.length} 个资源`;
  if (elements.mediaCount.textContent !== count) elements.mediaCount.textContent = count;
  elements.mediaCount.hidden = !initialized || !isWebTab(target);
  elements.candidateList.hidden = !candidates.length;
  elements.empty.hidden = Boolean(candidates.length);

  if (!candidates.length) {
    [elements.emptyTitle.textContent, elements.emptyDetail.textContent] = emptyMessage();
  }

  const active = new Set(jobs.filter((job) => activeStates.has(job.state)).map((job) => job.candidateId));
  const busy = candidates.map(({ id }) => active.has(id) || pendingStarts.get(id) === version);
  const signature = JSON.stringify([version, candidates, busy]);
  if (candidateSignature !== signature) {
    candidateSignature = signature;
    replaceRows(elements.candidateList, candidates.map((candidate, index) =>
      candidateRow(candidate, busy[index])));
  }
}

function jobRow(job) {
  const row = element("li", "job");
  row.dataset.testid = "job";
  row.dataset.key = job.id;
  row.dataset.state = job.state;
  const filename = job.filename || "网页视频";

  const status = [job.state === "downloading" && job.merging ? "正在合并音画" : jobLabels[job.state] || job.state];
  const partial = activeStates.has(job.state);
  if (partial && job.totalSegments) {
    status.push(`${job.completedSegments || 0} / ${job.totalSegments} 个分片`);
  }
  if (partial && job.receivedBytes) status.push(fileSize(job.receivedBytes));

  const title = element("p", "job-title", filename);
  title.title = filename;
  const meta = element("div", "job-meta");
  meta.append(element("span", "job-status", status.join(" · ")));

  if (partial) {
    const cancel = button("text-action", "取消", () => changeJob("CANCEL_DOWNLOAD", job));
    cancel.disabled = pendingCancels.get(job.id) === version;
    cancel.dataset.control = "cancel";
    cancel.dataset.testid = "cancel";
    meta.append(cancel);
  } else if (job.state === "complete" && Number.isInteger(job.downloadId)) {
    const show = button("text-action", "在文件夹中显示", () => changeJob("SHOW_DOWNLOAD", job));
    show.dataset.control = "show";
    show.dataset.testid = "show-download";
    meta.append(show);
  }
  row.append(title, meta);

  if (partial) {
    const progress = element("progress", "job-progress");
    progress.setAttribute("aria-label", "下载进度");
    const max = job.totalSegments || job.totalBytes;
    if (max > 0) {
      progress.max = max;
      progress.value = job.totalSegments ? job.completedSegments || 0 : job.receivedBytes || 0;
    }
    row.append(progress);
  }
  if (job.error) row.append(element("p", "job-error", job.error));
  return row;
}

function renderJobs(jobs) {
  elements.jobs.hidden = !jobs.length;
  elements.jobCount.textContent = `${jobs.length} 个任务`;
  const signature = JSON.stringify([version, jobs, [...pendingCancels]]);
  if (jobSignature !== signature) {
    jobSignature = signature;
    replaceRows(elements.jobList, jobs.map(jobRow));
  }
}

async function historyAction(action, successText, failureText) {
  historyNotice = undefined;
  try {
    await action();
    if (successText) historyNotice = { text: successText, tone: "info" };
  } catch (error) {
    historyNotice = { text: failureText || error.message, tone: "error" };
  }
  renderHistory();
}

function historyRow(item) {
  const row = element("li", "job");
  const missing = item.state === "complete" && !item.exists;
  row.dataset.testid = "history-item";
  row.dataset.key = item.id;
  row.dataset.state = missing ? "missing" : item.state;
  const title = element("p", "job-title", item.filename);
  title.title = item.filename;

  const date = new Date(item.date);
  const status = [
    missing ? "文件已移动、改名或删除" : jobLabels[item.state],
    Number.isFinite(date.getTime()) ? historyDates.format(date) : "",
    item.bytes > 0 ? fileSize(item.bytes) : "",
  ].filter(Boolean);
  const meta = element("div", "job-meta");
  meta.append(element("span", "job-status", status.join(" · ")));
  row.append(title, meta);
  if (item.state !== "complete") return row;
  const actions = element("div", "history-actions");
  if (!missing || (item.folder && historyData.fileAccess)) {
    const reveal = button("text-action", missing ? "打开原文件夹" : "在文件夹中显示", () =>
      historyAction(() => callBackground("SHOW_HISTORY_DOWNLOAD", undefined, { id: item.id })));
    if (missing) reveal.title = "在浏览器中打开原文件夹";
    reveal.dataset.control = "show";
    reveal.dataset.testid = "show-history-download";
    actions.append(reveal);
  }
  if (item.folder) {
    const copy = button("text-action", "复制文件夹路径", () =>
      historyAction(() => navigator.clipboard.writeText(item.folder), "文件夹路径已复制", `请手动复制 ${item.folder}`));
    copy.title = item.folder;
    copy.dataset.control = "copy";
    copy.dataset.testid = "copy-history-folder";
    actions.append(copy);
  }
  if (actions.childElementCount) row.append(actions);
  return row;
}

function renderHistory() {
  const items = historyData?.items || [];
  elements.historyCount.hidden = !items.length;
  elements.historyCount.textContent = items.length ? `${historyData.total} 条记录` : "";
  const message = historyNotice?.text || historyError
    || (!items.length && (historyReading ? "正在读取下载历史…" : "暂无下载记录")) || "";
  elements.historyMessage.hidden = !message;
  elements.historyMessage.textContent = message;
  elements.historyMessage.dataset.tone = historyNotice?.tone || (historyError ? "error" : "");
  elements.historyRefresh.disabled = historyReading;
  elements.historyRefresh.setAttribute("aria-busy", String(historyReading));
  elements.historyMore.hidden = !(historyData && items.length < historyData.total);
  elements.historyMore.disabled = historyReading;
  if (renderedHistory !== historyData) {
    renderedHistory = historyData;
    replaceRows(elements.historyList, items.map(historyRow));
  }
}

async function refreshHistory() {
  if (!historyOpen) return;
  if (historyReading) {
    historyQueued = true;
    return;
  }
  historyReading = true;
  historyError = undefined;
  renderHistory();
  try {
    const reply = await callBackground("GET_DOWNLOAD_HISTORY", undefined, { limit: historyLimit });
    historyData = reply.history;
  } catch (error) {
    historyError = error.message;
  } finally {
    historyReading = false;
    renderHistory();
    if (historyQueued) {
      historyQueued = false;
      void refreshHistory();
    }
  }
}

function refreshHistoryView() {
  historyNotice = undefined;
  clearTimeout(historyFollowup);
  void refreshHistory();
  // Chromium updates file existence after returning the initial search result.
  historyFollowup = setTimeout(refreshHistory, 3000);
}

function showHistory(open) {
  if (historyOpen === open) return;
  historyOpen = open;
  elements.scanTab.setAttribute("aria-pressed", String(!open));
  elements.historyTab.setAttribute("aria-pressed", String(open));
  elements.scanView.hidden = open;
  elements.scan.hidden = open;
  elements.networkFooter.hidden = open;
  elements.historyView.hidden = !open;
  elements.historyRefresh.hidden = !open;
  if (open) refreshHistoryView();
  else clearTimeout(historyFollowup);
}

function render() {
  renderPage();
  elements.feedback.hidden = !notice;
  const feedback = notice?.text || "";
  if (elements.feedback.textContent !== feedback) elements.feedback.textContent = feedback;
  elements.feedback.dataset.tone = notice?.tone || "";
  renderCandidates(state?.candidates || [], state?.jobs || []);
  renderJobs(state?.jobs || []);
}

async function toggleNetwork() {
  if (permissionBusy) return;
  const wasEnabled = Boolean(state?.networkEnabled);
  const context = version;
  permissionBusy = true;
  render();
  try {
    const granted = !wasEnabled && await chrome.permissions.request({ origins });
    const removed = wasEnabled && await chrome.permissions.remove({ origins });
    if (context !== version) return;
    if (!granted && !removed) {
      setNotice(wasEnabled ? "暂时无法关闭增强检测。" : "可随时开启增强检测。", "info");
    } else if (granted) {
      setNotice("增强检测已开启。请播放视频，或刷新网页后重新播放。", "info", true);
      await scanTarget();
    } else {
      setNotice("增强检测已关闭。", "info");
    }
  } catch (error) {
    if (context === version) setNotice(error.message || "暂时无法更新权限。", "error");
  } finally {
    permissionBusy = false;
    render();
    queueRefresh();
  }
}

async function startDownload(candidate) {
  if (!isWebTab(target) || pendingStarts.get(candidate.id) === version) return;
  const context = version;
  const tabId = target.id;
  const quality = selectedQualities.get(candidate.id) || "best";
  pendingStarts.set(candidate.id, context);
  notice = undefined;
  render();
  try {
    if (candidate.kind !== "direct" && !state?.networkEnabled && !(candidate.xMediaId && state?.xVideoAllowed)) {
      const granted = await chrome.permissions.request({ origins });
      if (context !== version) return;
      if (!granted) {
        setNotice("开启增强检测后，片流才能读取跨站播放清单和分片。", "info");
        return;
      }
    }
    const reply = await callBackground("START_DOWNLOAD", tabId, { candidateId: candidate.id, quality });
    if (context === version && state && reply.job) {
      stateRequest += 1;
      const jobs = (state.jobs || []).filter(({ id }) => id !== reply.job.id);
      state = { ...state, jobs: [reply.job, ...jobs] };
    }
  } catch (error) {
    if (context === version) setNotice(error.message || "暂时无法开始下载。", "error");
  } finally {
    if (pendingStarts.get(candidate.id) === context) pendingStarts.delete(candidate.id);
    render();
    queueRefresh();
  }
}

async function changeJob(type, job) {
  const context = version;
  if (type === "CANCEL_DOWNLOAD") {
    pendingCancels.set(job.id, context);
    render();
  }
  try {
    await callBackground(type, target?.id, { jobId: job.id });
  } catch (error) {
    if (context === version) setNotice(error.message, "error");
  } finally {
    if (pendingCancels.get(job.id) === context) pendingCancels.delete(job.id);
    render();
    queueRefresh();
  }
}

async function copyLink(url) {
  try {
    await navigator.clipboard.writeText(url);
    setNotice("链接已复制。", "info");
  } catch {
    setNotice("暂时无法访问剪贴板，请从浏览器工具栏打开片流后重试。", "error");
  }
}

elements.scan.addEventListener("click", () => {
  notice = undefined;
  void scanTarget();
});
elements.network.addEventListener("click", toggleNetwork);
elements.scanTab.addEventListener("click", () => showHistory(false));
elements.historyTab.addEventListener("click", () => showHistory(true));
elements.historyRefresh.addEventListener("click", refreshHistoryView);
elements.historyFolder.addEventListener("click", () =>
  historyAction(() => chrome.downloads.showDefaultFolder(), undefined, "暂时无法打开默认下载文件夹。"));
elements.historyMore.addEventListener("click", () => {
  historyLimit += historyPageSize;
  void refreshHistory();
});
chrome.downloads.onCreated.addListener(refreshHistory);
chrome.downloads.onChanged.addListener(refreshHistory);
chrome.downloads.onErased.addListener(refreshHistory);
chrome.tabs.onActivated.addListener(({ windowId }) => {
  if (!target || target.windowId === undefined || windowId === target.windowId) void updateTarget(true);
});
chrome.tabs.onRemoved.addListener((id) => {
  if (target?.id === id) void updateTarget(true);
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (target?.id !== id) return;
  if (change.status === "loading" || change.url) setTarget(tab, true);
  if (change.status === "complete" || (change.url && tab.status === "complete")) {
    void updateTarget(true);
  }
});
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "session" || area === "local") queueRefresh();
});
chrome.permissions.onAdded.addListener(queueRefresh);
chrome.permissions.onRemoved.addListener(queueRefresh);
setInterval(() => {
  if (state?.jobs?.some((job) => activeStates.has(job.state))) queueRefresh();
}, 1300);

void updateTarget(true);
