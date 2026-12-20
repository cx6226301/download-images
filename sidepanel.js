import { collectLoadedImages } from "./collector.js";
import { fileNameFromHttpUrl, fileNameFromTitle, uniqueName } from "./naming.js";

const titleEl = document.querySelector("#page-title");
const statusEl = document.querySelector("#status");
const gridEl = document.querySelector("#grid");
const rescanButton = document.querySelector("#rescan");
const selectAllButton = document.querySelector("#select-all");
const selectNoneButton = document.querySelector("#select-none");
const downloadButton = document.querySelector("#download-selected");
const minWidthInput = document.querySelector("#min-width");

const state = {
  items: [],
  pageTitle: "",
  phase: "loading",
  error: "",
  minWidth: 200,
  scanned: false,
};

let nextId = 1;
let scanning = false;
let ownedTabId = null;
let flashTimer = 0;
let viewerItemId = null;
let viewerTabId = null;
let viewerToken = "";
const retainedBlobs = new Set();
const sessionUsed = new Set();

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.token !== viewerToken) return;
  if (message.type === "viewer-download") {
    const item = state.items.find((entry) => entry.id === viewerItemId);
    if (item) startDownloads([item]);
    return;
  }
  if (message.type === "viewer-closed") {
    viewerItemId = null;
    viewerTabId = null;
    viewerToken = "";
  }
});

window.addEventListener("pagehide", () => {
  if (ownedTabId == null) return;
  const tabId = ownedTabId;
  ownedTabId = null;
  chrome.debugger.detach({ tabId }, () => {});
});

rescanButton.addEventListener("click", () => {
  scan();
});

selectAllButton.addEventListener("click", () => {
  for (const item of visibleItems()) item.checked = true;
  syncChecks();
});

selectNoneButton.addEventListener("click", () => {
  for (const item of visibleItems()) item.checked = false;
  syncChecks();
});

downloadButton.addEventListener("click", () => {
  const selected = state.items.filter((item) => item.checked);
  if (!selected.length) {
    flash("请先勾选图片");
    return;
  }
  startDownloads(selected);
});

minWidthInput.addEventListener("input", () => {
  state.minWidth = readMinWidth();
  render();
});

gridEl.addEventListener("click", (event) => {
  const zoom = event.target.closest("[data-action='zoom']");
  if (zoom) {
    const item = state.items.find((entry) => String(entry.id) === zoom.dataset.id);
    if (item) openViewer(item);
    return;
  }
  const button = event.target.closest("[data-action='one']");
  if (!button) return;
  const item = state.items.find((entry) => String(entry.id) === button.dataset.id);
  if (item) startDownloads([item]);
});

gridEl.addEventListener("change", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.dataset.id) return;
  const item = state.items.find((entry) => String(entry.id) === input.dataset.id);
  if (item) item.checked = input.checked;
});

scan();

function readMinWidth() {
  const raw = minWidthInput.value.trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function hiddenByWidth(item) {
  return state.minWidth > 0 && item.width != null && item.width < state.minWidth;
}

function visibleItems() {
  return state.items.filter((item) => !hiddenByWidth(item));
}

function syncChecks() {
  for (const input of gridEl.querySelectorAll("input[data-id]")) {
    const item = state.items.find((entry) => String(entry.id) === input.dataset.id);
    if (item) input.checked = item.checked;
  }
}

function flash(text) {
  statusEl.textContent = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(updateStatus, 1600);
}

async function currentTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active) return active;
  const win = await chrome.windows.getCurrent({ populate: true });
  return (win.tabs || []).find((tab) => tab.active) || null;
}

function pageAllowsScan(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function setBusy(busy) {
  rescanButton.disabled = busy;
  selectAllButton.disabled = busy;
  selectNoneButton.disabled = busy;
  downloadButton.disabled = busy;
}

async function scan() {
  if (scanning) return;
  scanning = true;
  state.phase = "loading";
  state.error = "";
  state.scanned = false;
  closeViewer();
  releasePreviews(state.items);
  state.items = [];
  render();
  setBusy(true);
  statusEl.textContent = "读取中";
  try {
    const tab = await currentTab();
    if (!tab || tab.id == null) throw new Error("找不到当前标签页");
    state.pageTitle = tab.title || "无标题";
    titleEl.textContent = state.pageTitle;
    titleEl.title = state.pageTitle;
    if (!pageAllowsScan(tab.url || "")) throw new Error("此页面不支持读取图片缓存");

    let injected;
    try {
      injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: false },
        world: "MAIN",
        func: collectLoadedImages,
      });
    } catch (error) {
      throw new Error(mapScriptError(error));
    }
    const payload = injected && injected[0] ? injected[0].result : null;
    const collected = payload && Array.isArray(payload.images) ? payload.images : [];
    const items = collected.map((entry) => makeItem(entry));
    statusEl.textContent = "读取中";
    try {
      await readHttpCache(tab.id, items, (done, total) => {
        statusEl.textContent = `读取中（${done}/${total}）`;
      });
    } catch (error) {
      const message = error && error.code === "DEBUGGER_BUSY"
        ? "无法读取缓存：这个标签已在调试"
        : mapDebuggerError(error);
      state.error = message;
      for (const item of items) {
        if (!item.local && isHttpUrl(item.url) && !item.bytes) item.result = message;
      }
    }
    let localIndex = 0;
    for (const item of items) {
      if (item.bytes) item.mime = preferredMime(item.mime, item.bytes);
      if (item.local) {
        localIndex += 1;
        item.localIndex = localIndex;
        item.label = fileNameFromTitle(state.pageTitle, localIndex, item.mime);
      } else {
        item.label = fileNameFromHttpUrl(item.url, item.mime);
      }
    }
    await measureMissingSizes(items);
    state.items = await dedupeByBytes(items);
    state.scanned = true;
  } catch (error) {
    state.error = error && error.message ? error.message : "读取失败";
  } finally {
    scanning = false;
    state.phase = "ready";
    try {
      await refreshUsedNames();
    } catch {
      // Existing download names are only used to avoid collisions.
    }
    setBusy(false);
    render();
  }
}

function makeItem(entry) {
  const item = {
    id: nextId,
    url: entry.url,
    width: numberOrNull(entry.width),
    height: numberOrNull(entry.height),
    local: Boolean(entry.local),
    mime: entry.mime || "",
    bytes: null,
    checked: false,
    result: "",
    label: "",
    localIndex: 0,
    previewUrl: "",
    downloading: false,
  };
  nextId += 1;
  if (entry.base64) {
    try {
      item.bytes = decodeBase64(entry.base64);
      if (!item.bytes || !item.bytes.length) item.result = "读取失败";
    } catch {
      item.result = "读取失败";
    }
  }
  if (entry.local && !(item.bytes && item.bytes.length)) {
    item.result = entry.readError || item.result || "读取失败";
  }
  return item;
}

function numberOrNull(value) {
  return typeof value === "number" && value > 0 ? value : null;
}

function canPreviewAndDownload(item) {
  if (!item.bytes || !item.bytes.length) return false;
  const result = item.result || "";
  if (result === "读取失败" || result === "缓存里没有" || result.startsWith("失败")) return false;
  if (item.label === "读取失败") return false;
  return true;
}

function originalFilenameScore(item) {
  const url = item.url || "";
  if (!isHttpUrl(url)) return 0;
  let segment = "";
  try {
    segment = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    return 0;
  }
  if (/\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(segment)) return 50;
  if (/\.[A-Za-z0-9]{1,8}$/.test(segment)) return 20;
  return 5;
}

function dedupeScore(item) {
  let score = originalFilenameScore(item);
  if (canPreviewAndDownload(item)) score += 1000;
  return score;
}

function describeDedupe(item) {
  return {
    label: item.label || "",
    url: item.url || "",
    result: item.result || "",
  };
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let index = 0; index < view.length; index += 1) {
    hex += view[index].toString(16).padStart(2, "0");
  }
  return hex;
}

async function dedupeByBytes(items) {
  const groups = new Map();
  const order = [];
  for (const item of items) {
    if (!item.bytes || !item.bytes.length) {
      order.push({ item });
      continue;
    }
    const digest = await sha256Hex(item.bytes);
    let group = groups.get(digest);
    if (!group) {
      group = [];
      groups.set(digest, group);
      order.push({ digest });
    }
    group.push(item);
  }
  const kept = [];
  const merged = [];
  for (const entry of order) {
    if (entry.item) {
      kept.push(entry.item);
      continue;
    }
    const group = groups.get(entry.digest);
    groups.delete(entry.digest);
    let winner = group[0];
    let winnerScore = dedupeScore(winner);
    for (let index = 1; index < group.length; index += 1) {
      const score = dedupeScore(group[index]);
      if (score > winnerScore) {
        winner = group[index];
        winnerScore = score;
      }
    }
    kept.push(winner);
    if (group.length > 1) {
      merged.push({
        kept: describeDedupe(winner),
        dropped: group.filter((item) => item !== winner).map(describeDedupe),
      });
    }
  }
  return kept;
}

function isHttpUrl(url) {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

function resourceIdentity(url) {
  if (!url) return "";
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  return urlWithoutHash(url);
}

function acceptedImageUrl(url) {
  const key = resourceIdentity(url);
  if (!key) return "";
  if (key.startsWith("blob:") || key.startsWith("data:")) return key;
  try {
    const parsed = new URL(key);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function isListedImage(resource) {
  const mime = String(resource.mimeType || "").split(";")[0].trim().toLowerCase();
  return resource.type === "Image" || mime.startsWith("image/");
}

function mergeCachedImages(items, resources) {
  const seen = new Set(items.map((item) => resourceIdentity(item.url)));
  for (const resource of resources) {
    if (!isListedImage(resource)) continue;
    const url = acceptedImageUrl(resource.absolute || resource.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const mime = String(resource.mimeType || "").split(";")[0].trim();
    items.push(makeItem({ url, mime, local: false }));
  }
}

async function measureMissingSizes(items) {
  for (const item of items) {
    if (item.width != null || !item.bytes || !item.bytes.length) continue;
    const header = sizeFromHeader(item.bytes);
    if (header) {
      item.width = header.width;
      item.height = header.height;
      continue;
    }
    let bitmap = null;
    try {
      const type = item.mime && item.mime.startsWith("image/") ? item.mime : "application/octet-stream";
      bitmap = await createImageBitmap(new Blob([item.bytes], { type }));
      if (bitmap.width > 0) item.width = bitmap.width;
      if (bitmap.height > 0) item.height = bitmap.height;
    } catch {
      // Bytes that are not a decodable image stay listed with unknown size.
    } finally {
      if (bitmap) bitmap.close();
    }
  }
}

function sizeFromHeader(bytes) {
  if (!bytes || bytes.length < 24) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getInt32(18, true);
    const height = Math.abs(view.getInt32(22, true));
    if (width > 0 && height > 0) return { width, height };
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      if (width > 0 && height > 0) return { width, height };
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const size = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (size < 2) break;
    offset += 2 + size;
  }
  return null;
}

async function readHttpCache(tabId, items, onProgress) {
  const debuggee = { tabId };
  let owned = false;
  try {
    try {
      await chrome.debugger.attach(debuggee, "1.3");
      owned = true;
      ownedTabId = tabId;
    } catch (error) {
      if (!isForeignDebuggerError(error)) throw error;
      try {
        await chrome.debugger.sendCommand(debuggee, "Page.getResourceTree");
        owned = true;
        ownedTabId = tabId;
      } catch {
        const blocked = new Error("无法读取缓存：这个标签已在调试");
        blocked.code = "DEBUGGER_BUSY";
        throw blocked;
      }
    }
    await chrome.debugger.sendCommand(debuggee, "Page.enable");
    const tree = await chrome.debugger.sendCommand(debuggee, "Page.getResourceTree");
    const resources = flattenResources(tree && tree.frameTree);
    mergeCachedImages(items, resources);
    const httpItems = items.filter((item) => !item.local && isHttpUrl(item.url) && !(item.bytes && item.bytes.length));
    for (let index = 0; index < httpItems.length; index += 1) {
      onProgress(index + 1, httpItems.length);
      const item = httpItems[index];
      const match = findResource(resources, item.url);
      if (!match) {
        item.result = "缓存里没有";
        continue;
      }
      try {
        const content = await chrome.debugger.sendCommand(debuggee, "Page.getResourceContent", {
          frameId: match.frameId,
          url: match.url,
        });
        const bytes = contentToBytes(content);
        if (!bytes || !bytes.length) {
          item.result = "缓存里没有";
          continue;
        }
        item.bytes = bytes;
        item.mime = item.mime || match.mimeType || "";
        item.result = "";
      } catch (error) {
        if (isDebuggerGone(error)) {
          const message = "读取中断";
          item.result = `失败：${message}`;
          for (let rest = index + 1; rest < httpItems.length; rest += 1) {
            if (!httpItems[rest].bytes) httpItems[rest].result = `失败：${message}`;
          }
          if (/not attached|detached/i.test(String(error.message || error))) owned = false;
          break;
        }
        const message = String(error && error.message || error || "");
        if (/no resource with given/i.test(message) || /not found/i.test(message)) {
          item.result = "缓存里没有";
        } else {
          item.result = `失败：${message || "读取失败"}`;
        }
      }
    }
  } finally {
    if (owned) await detachOwned(tabId);
  }
}

async function detachOwned(tabId) {
  if (ownedTabId === tabId) ownedTabId = null;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // The session is already gone. Do not touch another debugger.
  }
}

function flattenResources(frameTree) {
  const resources = [];
  const stack = frameTree ? [frameTree] : [];
  while (stack.length) {
    const node = stack.pop();
    const frameId = node.frame && node.frame.id;
    const frameUrl = node.frame && node.frame.url;
    for (const resource of node.resources || []) {
      if (resource && resource.url && frameId) {
        let absolute = resource.url;
        try {
          absolute = new URL(resource.url, frameUrl || undefined).href;
        } catch {
          absolute = resource.url;
        }
        resources.push({
          frameId,
          url: resource.url,
          absolute,
          type: resource.type || "",
          mimeType: resource.mimeType || "",
        });
      }
    }
    for (const child of node.childFrames || []) stack.push(child);
  }
  return resources;
}

function urlHref(url) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function urlWithoutHash(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    const index = url.indexOf("#");
    return index === -1 ? url : url.slice(0, index);
  }
}

function findResource(resources, target) {
  const exactKey = urlHref(target);
  const hashlessKey = urlWithoutHash(target);
  const exact = [];
  const hashless = [];
  for (const resource of resources) {
    const absolute = resource.absolute || resource.url;
    if (absolute === target || urlHref(absolute) === exactKey) exact.push(resource);
    else if (urlWithoutHash(absolute) === hashlessKey) hashless.push(resource);
  }
  const pool = exact.length ? exact : hashless;
  if (!pool.length) return null;
  return pool.find((resource) => resource.type === "Image" || resource.mimeType.startsWith("image/")) || pool[0];
}

function contentToBytes(content) {
  if (!content || content.content == null || content.content === "") return null;
  if (content.base64Encoded) return decodeBase64(content.content);
  return new TextEncoder().encode(content.content);
}

function decodeBase64(value) {
  const binary = atob(String(value).replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function sniffMime(bytes) {
  if (!bytes || bytes.length < 12) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 180)).trim().toLowerCase();
  if (head.includes("<svg")) return "image/svg+xml";
  return "";
}

function preferredMime(mime, bytes) {
  const clean = String(mime || "").split(";")[0].trim().toLowerCase();
  if (clean.startsWith("image/")) return clean;
  return sniffMime(bytes) || clean;
}

function mapScriptError(error) {
  const message = String(error && error.message || error || "");
  if (/activeTab|permission|access this host/i.test(message)) return "请先点击工具栏图标，再扫描当前页面";
  if (/cannot be scripted|cannot access|error page/i.test(message)) return "此页面不支持读取图片缓存";
  return `读取失败：${message || "无法注入页面"}`;
}

function isForeignDebuggerError(error) {
  const message = String(error && error.message || error || "");
  return /another debugger is already attached/i.test(message) || /cannot attach to this target/i.test(message);
}

function isDebuggerGone(error) {
  const message = String(error && error.message || error || "");
  return /detached/i.test(message) || /not attached/i.test(message) || /target closed/i.test(message);
}

function mapDebuggerError(error) {
  const message = String(error && error.message || error || "");
  if (/closed/i.test(message)) return "标签页已关闭";
  if (/chrome:|cannot access/i.test(message)) return "此页面不支持读取图片缓存";
  return `读取失败：${message || "无法读取缓存"}`;
}

function releasePreviews(items) {
  for (const item of items) {
    if (!item.previewUrl) continue;
    URL.revokeObjectURL(item.previewUrl);
    item.previewUrl = "";
  }
}

function ensurePreview(item) {
  if (item.previewUrl || !item.bytes || !item.bytes.length) return;
  const blob = new Blob([item.bytes], { type: item.mime || "application/octet-stream" });
  item.previewUrl = URL.createObjectURL(blob);
}

function render() {
  const scrollY = window.scrollY;
  updateStatus();
  gridEl.replaceChildren();
  if (!state.scanned) return;
  if (!state.items.length) {
    if (!state.error) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "当前页面没有已加载的图片";
      gridEl.append(empty);
    }
    return;
  }
  const visible = visibleItems();
  if (!visible.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = `没有宽度达到 ${state.minWidth} 像素的图片`;
    gridEl.append(empty);
    return;
  }
  for (const item of visible) {
    gridEl.append(renderCard(item));
  }
  window.scrollTo(0, scrollY);
}

function renderCard(item) {
  const card = document.createElement("article");
  card.className = "card";

  const checkLabel = document.createElement("label");
  checkLabel.className = "check";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.dataset.id = String(item.id);
  checkbox.checked = item.checked;
  const checkText = document.createElement("span");
  checkText.textContent = "选择";
  checkLabel.append(checkbox, checkText);

  const thumb = document.createElement("button");
  thumb.type = "button";
  thumb.className = "thumb";
  thumb.dataset.action = "zoom";
  thumb.dataset.id = String(item.id);
  thumb.title = "放大";
  ensurePreview(item);
  if (item.previewUrl && item.previewUrl.startsWith("blob:")) {
    const image = document.createElement("img");
    image.alt = "预览";
    image.draggable = false;
    image.src = item.previewUrl;
    thumb.append(image);
  } else {
    const placeholder = document.createElement("div");
    placeholder.className = "placeholder";
    placeholder.textContent = item.result === "缓存里没有" ? "缓存里没有" : "无预览";
    thumb.append(placeholder);
  }

  const downloadOne = document.createElement("button");
  downloadOne.type = "button";
  downloadOne.className = "one";
  downloadOne.dataset.action = "one";
  downloadOne.dataset.id = String(item.id);
  downloadOne.textContent = "下载";

  const name = document.createElement("p");
  name.className = "name";
  name.textContent = item.label || "图片";
  name.title = item.local ? "内嵌图片" : item.url;

  const meta = document.createElement("p");
  meta.className = "meta";
  meta.textContent = item.width != null && item.height != null ? `${item.width}×${item.height}` : "尺寸未知";

  const result = document.createElement("p");
  result.className = `result ${resultClass(item.result)}`;
  result.dataset.result = String(item.id);
  result.textContent = item.result || "";

  card.append(checkLabel, thumb, downloadOne, name, meta, result);
  return card;
}

function openViewer(item) {
  showOnPage(item).catch((error) => {
    flash(error && error.message ? error.message : "无法打开放大");
  });
}

async function showOnPage(item) {
  const tab = await currentTab();
  if (!tab || tab.id == null) throw new Error("找不到当前标签页");
  if (!pageAllowsScan(tab.url || "")) throw new Error("此页面不支持放大查看");
  viewerItemId = item.id;
  viewerTabId = tab.id;
  viewerToken = crypto.randomUUID();
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["viewer-overlay.js"],
    world: "ISOLATED",
  });
  await chrome.tabs.sendMessage(tab.id, {
    type: "viewer-show",
    token: viewerToken,
    label: item.label || "图片",
    mime: item.mime || "application/octet-stream",
    width: item.width,
    height: item.height,
    bytes: item.bytes && item.bytes.length ? Array.from(item.bytes) : null,
  });
}

function closeViewer() {
  const tabId = viewerTabId;
  const token = viewerToken;
  viewerItemId = null;
  viewerTabId = null;
  viewerToken = "";
  if (tabId == null || !token) return;
  chrome.tabs.sendMessage(tabId, { type: "viewer-hide", token }).catch(() => {});
}

function paintViewerResult(item) {
  if (viewerTabId == null || !viewerToken || item.id !== viewerItemId) return;
  chrome.tabs.sendMessage(viewerTabId, {
    type: "viewer-result",
    token: viewerToken,
    text: item.result || "",
    label: item.label || "图片",
  }).catch(() => {});
}

function resultClass(text) {
  if (!text) return "";
  if (text === "已保存") return "ok";
  if (text === "下载中") return "";
  return "bad";
}

function updateStatus() {
  if (state.phase === "loading") {
    if (!statusEl.textContent.startsWith("读取中")) statusEl.textContent = "读取中";
    return;
  }
  if (!state.scanned && state.error) {
    statusEl.textContent = state.error;
    return;
  }
  if (!state.scanned) return;
  if (!state.items.length) {
    statusEl.textContent = state.error || "";
    return;
  }
  const visible = visibleItems().length;
  const hidden = state.items.length - visible;
  const ready = state.items.filter((item) => item.bytes && item.bytes.length).length;
  let text = `共 ${state.items.length} 张，可下载 ${ready} 张`;
  if (hidden) text += `，已隐藏 ${hidden} 张宽度小于 ${state.minWidth} 的图`;
  if (state.error) text = `${state.error}。${text}`;
  statusEl.textContent = text;
}

async function refreshUsedNames() {
  const existing = await usedFilenames();
  for (const name of existing) sessionUsed.add(name);
}

function allocateName(item) {
  const rawName = item.local
    ? fileNameFromTitle(state.pageTitle, item.localIndex || 1, item.mime)
    : fileNameFromHttpUrl(item.url, item.mime);
  return uniqueName(rawName, sessionUsed);
}

function startDownloads(items) {
  for (const item of items) {
    if (item.downloading) continue;
    if (!item.bytes || !item.bytes.length) {
      if (!item.result) item.result = "缓存里没有";
      paintResult(item);
      continue;
    }
    const filename = allocateName(item);
    item.label = filename;
    const nameNode = cardName(item);
    if (nameNode) nameNode.textContent = filename;
    const blob = new Blob([item.bytes], { type: item.mime || "application/octet-stream" });
    retainedBlobs.add(blob);
    const url = URL.createObjectURL(blob);
    if (!url.startsWith("blob:")) {
      item.result = "失败：下载地址无效";
      paintResult(item);
      retainedBlobs.delete(blob);
      continue;
    }
    item.downloading = true;
    item.result = "下载中";
    paintResult(item);
    chrome.downloads.download({ url, filename, saveAs: false }).then(
      (downloadId) => finishDownload(item, downloadId, url, blob),
      (error) => {
        item.downloading = false;
        item.result = failureText(error && error.message ? error.message : "下载失败");
        paintResult(item);
        scheduleRelease(url, blob);
      },
    );
  }
}

async function finishDownload(item, downloadId, url, blob) {
  try {
    const outcome = await waitForDownload(downloadId);
    item.result = outcome.ok ? "已保存" : failureText(outcome.error);
    if (!outcome.keepUrl) scheduleRelease(url, blob);
  } catch (error) {
    item.result = failureText(error && error.message ? error.message : "下载失败");
    scheduleRelease(url, blob);
  } finally {
    item.downloading = false;
    paintResult(item);
  }
}

function scheduleRelease(url, blob) {
  setTimeout(() => {
    URL.revokeObjectURL(url);
    retainedBlobs.delete(blob);
  }, 1500);
}

function cardName(item) {
  const button = gridEl.querySelector(`[data-action='one'][data-id='${item.id}']`);
  if (!button) return null;
  return button.parentElement ? button.parentElement.querySelector(".name") : null;
}

async function usedFilenames() {
  const used = new Set();
  try {
    const existing = await chrome.downloads.search({ limit: 500, orderBy: ["-startTime"] });
    for (const entry of existing) {
      const base = String(entry.filename || "").split(/[/\\]/).pop();
      if (base) used.add(base);
    }
  } catch {
    // History is only a hint. Batch duplicates are still numbered.
  }
  return used;
}

function paintResult(item) {
  if (viewerItemId === item.id) paintViewerResult(item);
  const node = gridEl.querySelector(`[data-result='${item.id}']`);
  if (!node) return;
  node.textContent = item.result || "";
  node.className = `result ${resultClass(item.result)}`;
}

function failureText(code) {
  const message = String(code || "");
  if (/user gesture/i.test(message)) return "失败：请直接点击下载按钮";
  const map = {
    FILE_FAILED: "无法写入文件",
    FILE_ACCESS_DENIED: "没有写入权限",
    FILE_NO_SPACE: "磁盘空间不足",
    FILE_NAME_TOO_LONG: "文件名过长",
    FILE_TOO_LARGE: "文件过大",
    FILE_VIRUS_INFECTED: "文件被拦截",
    FILE_BLOCKED: "文件被阻止",
    FILE_SECURITY_CHECK_FAILED: "安全检查未通过",
    USER_CANCELED: "已取消",
    USER_SHUTDOWN: "浏览器已关闭",
    CRASH: "下载中断",
    SERVER_FAILED: "下载失败",
    SERVER_BAD_CONTENT: "内容无效",
    NETWORK_FAILED: "下载失败",
    NETWORK_TIMEOUT: "下载超时",
    interrupted: "下载中断",
  };
  if (map[message]) return `失败：${map[message]}`;
  if (message.startsWith("失败：")) return message;
  return `失败：${message || "下载失败"}`;
}

function waitForDownload(id) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(timeout);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(result);
    };
    const onChanged = (delta) => {
      if (delta.id !== id) return;
      if (delta.state && delta.state.current === "complete") finish({ ok: true });
      else if (delta.state && delta.state.current === "interrupted") {
        finish({ ok: false, error: (delta.error && delta.error.current) || "interrupted" });
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    const timer = setInterval(() => {
      chrome.downloads.search({ id }).then((found) => {
        const entry = found && found[0];
        if (!entry) return;
        if (entry.state === "complete") finish({ ok: true });
        else if (entry.state === "interrupted") finish({ ok: false, error: entry.error || "interrupted" });
      }).catch(() => {});
    }, 400);
    const timeout = setTimeout(() => {
      chrome.downloads.search({ id }).then((found) => {
        const entry = found && found[0];
        if (entry && entry.state === "complete") finish({ ok: true });
        else if (entry && entry.state === "in_progress") finish({ ok: false, error: "下载仍在进行", keepUrl: true });
        else finish({ ok: false, error: (entry && entry.error) || "下载超时" });
      }).catch(() => finish({ ok: false, error: "下载超时" }));
    }, 90000);
  });
}
