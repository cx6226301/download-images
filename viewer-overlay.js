(() => {
  const MARK = "__tigerCacheViewer";
  const VERSION = 2;
  if (globalThis[MARK] && globalThis[MARK].version === VERSION) return;
  if (globalThis[MARK] && globalThis[MARK].listener) {
    chrome.runtime.onMessage.removeListener(globalThis[MARK].listener);
  }

  const MAX_NATIVE = 8;
  const HOST_ID = "tiger-cache-viewer";

  let host = null;
  let mask = null;
  let stage = null;
  let image = null;
  let band = null;
  let nameNode = null;
  let resultNode = null;
  let scaleNode = null;
  let boxButton = null;
  let token = "";
  let blobUrl = "";
  let imgW = 0;
  let imgH = 0;
  let scale = 1;
  let originX = 0;
  let originY = 0;
  let fitted = true;
  let armed = false;
  let drag = null;

  const listener = (message) => {
    if (!message || !message.type) return;
    if (message.type === "viewer-show") {
      show(message);
      return;
    }
    if (message.token !== token) return;
    if (message.type === "viewer-hide") hide(false);
    else if (message.type === "viewer-result") applyResult(message.text, message.label);
  };
  chrome.runtime.onMessage.addListener(listener);
  globalThis[MARK] = { version: VERSION, listener };

  function toBytes(value) {
    if (!value) return null;
    if (value instanceof Uint8Array) return value.byteLength ? value : null;
    if (Array.isArray(value)) return value.length ? Uint8Array.from(value) : null;
    if (typeof value.length === "number" && value.length > 0) {
      try {
        return Uint8Array.from(value);
      } catch {
        return null;
      }
    }
    return null;
  }

  function show(message) {
    token = message.token || "";
    ensure();
    revokeBlob();
    fitted = true;
    armed = false;
    drag = null;
    imgW = 0;
    imgH = 0;
    setArmed(false);
    nameNode.textContent = message.label || "图片";
    applyResult("", message.label);
    image.removeAttribute("src");
    image.hidden = true;
    band.hidden = true;
    const bytes = toBytes(message.bytes);
    if (!bytes) {
      setEmpty(message.label === "缓存里没有" ? "缓存里没有" : "无预览");
      paint();
      return;
    }
    setEmpty("");
    const blob = new Blob([bytes], { type: message.mime || "application/octet-stream" });
    blobUrl = URL.createObjectURL(blob);
    image.onload = () => {
      imgW = image.naturalWidth || message.width || 0;
      imgH = image.naturalHeight || message.height || 0;
      image.hidden = false;
      fit();
    };
    image.onerror = () => {
      setEmpty("无预览");
      image.hidden = true;
      paint();
    };
    image.src = blobUrl;
  }

  function ensure() {
    if (host && host.isConnected) return;
    for (const stale of document.querySelectorAll(`#${HOST_ID}`)) stale.remove();
    host = document.createElement("div");
    host.id = HOST_ID;
    const important = {
      position: "fixed",
      inset: "0",
      width: "100vw",
      height: "100vh",
      margin: "0",
      padding: "0",
      border: "0",
      "z-index": "2147483647",
      display: "block",
      "background": "transparent",
    };
    for (const [key, value] of Object.entries(important)) {
      host.style.setProperty(key, value, "important");
    }
    const shadow = host.attachShadow({ mode: "open" });
    mask = el("div");
    css(mask, "position:absolute;inset:0;background:rgba(2,6,23,.72);");
    const panel = el("div");
    css(panel, "position:absolute;inset:12px;display:flex;flex-direction:column;min-width:0;min-height:0;background:#0f172a;color:#f8fafc;font:13px/1.4 system-ui,sans-serif;border-radius:10px;overflow:hidden;box-shadow:0 12px 40px rgba(0,0,0,.35);");
    const bar = el("div");
    css(bar, "flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:8px 10px;background:#020617;color:#f8fafc;");
    const closeButton = button("关闭", "viewer-close");
    boxButton = button("框选放大", "viewer-box");
    const outButton = button("缩小", "viewer-out");
    const resetButton = button("还原", "viewer-reset");
    nameNode = el("span");
    nameNode.id = "viewer-name";
    css(nameNode, "flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e2e8f0;");
    resultNode = el("span");
    resultNode.id = "viewer-result";
    css(resultNode, "flex:0 1 180px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#cbd5e1;");
    scaleNode = el("span");
    scaleNode.id = "viewer-scale";
    css(scaleNode, "flex:0 0 auto;color:#94a3b8;");
    const downloadButton = button("下载", "viewer-download");
    css(downloadButton, buttonCss() + "background:#1d4ed8;border-color:#1d4ed8;color:#fff;");
    bar.append(closeButton, boxButton, outButton, resetButton, nameNode, resultNode, scaleNode, downloadButton);
    stage = el("div");
    stage.id = "viewer-stage";
    css(stage, "position:relative;flex:1 1 auto;min-height:0;overflow:hidden;background:#111827;touch-action:none;cursor:grab;");
    image = el("img");
    image.id = "viewer-image";
    image.alt = "";
    image.draggable = false;
    css(image, "position:absolute;left:0;top:0;transform-origin:0 0;user-select:none;-webkit-user-drag:none;");
    band = el("div");
    band.id = "viewer-band";
    band.hidden = true;
    css(band, "position:absolute;border:2px solid #38bdf8;background:rgba(56,189,248,.22);box-sizing:border-box;pointer-events:none;");
    const empty = el("div");
    empty.id = "viewer-empty";
    css(empty, "position:absolute;inset:0;display:none;align-items:center;justify-content:center;color:#94a3b8;pointer-events:none;");
    stage.append(image, band, empty);
    stage._empty = empty;
    panel.append(bar, stage);
    shadow.append(mask, panel);
    document.documentElement.append(host);

    mask.addEventListener("pointerdown", (event) => {
      if (event.target !== mask) return;
      mask.dataset.arm = "1";
    });
    mask.addEventListener("click", (event) => {
      if (event.target !== mask || mask.dataset.arm !== "1" || drag) return;
      hide(true);
    });
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    panel.addEventListener("click", (event) => event.stopPropagation());
    panel.addEventListener("wheel", (event) => {
      if (!stage.contains(event.target)) event.preventDefault();
    }, { passive: false });

    closeButton.addEventListener("click", () => hide(true));
    boxButton.addEventListener("click", () => setArmed(!armed));
    outButton.addEventListener("click", () => zoomBy(1 / 1.25, viewCenter()));
    resetButton.addEventListener("click", () => fit());
    downloadButton.addEventListener("click", () => {
      if (!token) return;
      chrome.runtime.sendMessage({ type: "viewer-download", token });
    });

    stage.addEventListener("pointerdown", onPointerDown);
    stage.addEventListener("pointermove", onPointerMove);
    stage.addEventListener("pointerup", onPointerUp);
    stage.addEventListener("pointercancel", onPointerUp);
    stage.addEventListener("wheel", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!imgW || !imgH) return;
      const rect = stage.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.0016);
      const limited = Math.min(1.25, Math.max(0.8, factor));
      zoomBy(limited, { x: event.clientX - rect.left, y: event.clientY - rect.top });
    }, { passive: false });
    window.addEventListener("resize", () => {
      if (!host || !host.isConnected) return;
      if (fitted) fit();
      else {
        clampPosition();
        paint();
      }
    });
  }

  function onPointerDown(event) {
    if (!imgW || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    stage.setPointerCapture(event.pointerId);
    const point = stagePoint(event);
    drag = {
      id: event.pointerId,
      mode: armed ? "box" : "pan",
      x: point.x,
      y: point.y,
      originX,
      originY,
      moved: false,
    };
    if (drag.mode === "box") {
      placeBand(point.x, point.y, 0, 0);
      band.hidden = false;
    }
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const point = stagePoint(event);
    const dx = point.x - drag.x;
    const dy = point.y - drag.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
    if (drag.mode === "pan") {
      if (!drag.moved || fitted) return;
      originX = drag.originX + dx;
      originY = drag.originY + dy;
      clampPosition();
      paint();
      return;
    }
    placeBand(drag.x, drag.y, dx, dy);
  }

  function onPointerUp(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const ended = drag;
    const picked = band.getBoundingClientRect();
    drag = null;
    band.hidden = true;
    if (ended.mode === "box") {
      setArmed(false);
      if (ended.moved) zoomToBand(picked);
    }
  }

  function zoomToBand(rect) {
    const stageRect = stage.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;
    if (width < 8 || height < 8) return;
    const left = (rect.left - stageRect.left - originX) / scale;
    const top = (rect.top - stageRect.top - originY) / scale;
    const next = Math.min(maxScale(), Math.min(stageRect.width / (width / scale), stageRect.height / (height / scale)));
    const centerX = left + (width / scale) / 2;
    const centerY = top + (height / scale) / 2;
    scale = Math.max(fitScale(), next);
    originX = stageRect.width / 2 - centerX * scale;
    originY = stageRect.height / 2 - centerY * scale;
    fitted = false;
    clampPosition();
    paint();
  }

  function placeBand(x, y, dx, dy) {
    const left = dx < 0 ? x + dx : x;
    const top = dy < 0 ? y + dy : y;
    band.style.left = `${left}px`;
    band.style.top = `${top}px`;
    band.style.width = `${Math.abs(dx)}px`;
    band.style.height = `${Math.abs(dy)}px`;
  }

  function stagePoint(event) {
    const rect = stage.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function viewCenter() {
    const rect = stage.getBoundingClientRect();
    return { x: rect.width / 2, y: rect.height / 2 };
  }

  function fitScale() {
    const rect = stage.getBoundingClientRect();
    if (!imgW || !imgH || rect.width < 1 || rect.height < 1) return 1;
    return Math.min(rect.width / imgW, rect.height / imgH);
  }

  function maxScale() {
    return Math.max(MAX_NATIVE, fitScale());
  }

  function fit() {
    scale = fitScale();
    fitted = true;
    center();
    paint();
  }

  function center() {
    const rect = stage.getBoundingClientRect();
    originX = (rect.width - imgW * scale) / 2;
    originY = (rect.height - imgH * scale) / 2;
  }

  function zoomBy(factor, anchor) {
    if (!imgW || !imgH) return;
    const next = Math.min(maxScale(), Math.max(fitScale(), scale * factor));
    const imageX = (anchor.x - originX) / scale;
    const imageY = (anchor.y - originY) / scale;
    scale = next;
    originX = anchor.x - imageX * scale;
    originY = anchor.y - imageY * scale;
    fitted = Math.abs(scale - fitScale()) < 0.004;
    if (fitted) {
      scale = fitScale();
      center();
    } else {
      clampPosition();
    }
    paint();
  }

  function clampPosition() {
    const rect = stage.getBoundingClientRect();
    const width = imgW * scale;
    const height = imgH * scale;
    if (width <= rect.width) originX = (rect.width - width) / 2;
    else originX = Math.min(0, Math.max(rect.width - width, originX));
    if (height <= rect.height) originY = (rect.height - height) / 2;
    else originY = Math.min(0, Math.max(rect.height - height, originY));
  }

  function paint() {
    if (image && imgW) {
      image.style.width = `${imgW}px`;
      image.style.height = `${imgH}px`;
      image.style.transform = `translate(${originX}px, ${originY}px) scale(${scale})`;
    }
    if (scaleNode) scaleNode.textContent = imgW ? `${scale.toFixed(2)}×` : "";
    if (stage) stage.style.cursor = armed ? "crosshair" : (fitted ? "default" : "grab");
    publish();
  }

  function publish() {
    if (!host) return;
    const stageRect = stage.getBoundingClientRect();
    const imageRect = image && !image.hidden ? image.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
    const hostRect = host.getBoundingClientRect();
    host.dataset.open = "1";
    host.dataset.scale = scale.toFixed(4);
    host.dataset.fit = fitScale().toFixed(4);
    host.dataset.fitted = fitted ? "1" : "0";
    host.dataset.armed = armed ? "1" : "0";
    host.dataset.hostBox = boxText(hostRect);
    host.dataset.stageBox = boxText(stageRect);
    host.dataset.imageBox = boxText(imageRect);
    host.dataset.natural = `${imgW}x${imgH}`;
  }

  function boxText(rect) {
    return [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value)).join(",");
  }

  function setEmpty(text) {
    const node = stage && stage._empty;
    if (!node) return;
    node.textContent = text || "";
    node.style.display = text ? "flex" : "none";
  }

  function setArmed(next) {
    armed = next && !!imgW;
    if (boxButton) boxButton.setAttribute("aria-pressed", armed ? "true" : "false");
    if (boxButton) boxButton.style.background = armed ? "#1d4ed8" : "#1e293b";
    if (stage) stage.style.cursor = armed ? "crosshair" : (fitted ? "default" : "grab");
    if (host) host.dataset.armed = armed ? "1" : "0";
  }

  function applyResult(text, label) {
    if (label && nameNode) nameNode.textContent = label;
    if (!resultNode) return;
    resultNode.textContent = text || "";
    resultNode.style.color = text === "已保存" ? "#6ee7b7" : text && text !== "下载中" ? "#fca5a5" : "#cbd5e1";
    if (host) host.dataset.result = text || "";
  }

  function hide(notify) {
    const current = token;
    revokeBlob();
    if (host) host.remove();
    host = null;
    token = "";
    drag = null;
    if (notify && current) chrome.runtime.sendMessage({ type: "viewer-closed", token: current });
  }

  function revokeBlob() {
    if (!blobUrl) return;
    URL.revokeObjectURL(blobUrl);
    blobUrl = "";
  }

  function el(tag) {
    return document.createElement(tag);
  }

  function button(text, id) {
    const node = el("button");
    node.type = "button";
    node.id = id;
    node.textContent = text;
    css(node, buttonCss());
    return node;
  }

  function buttonCss() {
    return "margin:0;padding:4px 10px;border:1px solid #334155;border-radius:6px;background:#1e293b;color:#f8fafc;font:inherit;cursor:pointer;flex:0 0 auto;";
  }

  function css(node, text) {
    node.style.cssText = text;
  }
})();
