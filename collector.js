// Runs in the page (MAIN world). Reads only what the document already loaded.
// Does not scroll, does not change src / data-src, and does not fetch http(s).
export async function collectLoadedImages() {
  function canonical(raw, base) {
    let absolute = raw;
    try {
      absolute = new URL(raw, base).href;
    } catch {
      return null;
    }
    if (absolute.startsWith("blob:") || absolute.startsWith("data:")) return absolute;
    try {
      const url = new URL(absolute);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function extractCssUrls(value) {
    if (!value || value === "none") return [];
    const found = [];
    let index = 0;
    while (index < value.length) {
      const start = value.indexOf("url(", index);
      if (start === -1) break;
      let cursor = start + 4;
      while (cursor < value.length && /\s/.test(value[cursor])) cursor += 1;
      if (cursor >= value.length) break;
      const quote = value[cursor];
      if (quote === '"' || quote === "'") {
        const end = value.indexOf(quote, cursor + 1);
        if (end === -1) break;
        const raw = value.slice(cursor + 1, end).trim();
        if (raw) found.push(raw);
        index = end + 1;
        continue;
      }
      const end = value.indexOf(")", cursor);
      if (end === -1) break;
      const raw = value.slice(cursor, end).trim();
      if (raw) found.push(raw);
      index = end + 1;
    }
    return found;
  }

  function encodeBase64(bytes) {
    let binary = "";
    const step = 8192;
    for (let index = 0; index < bytes.length; index += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, Math.min(index + step, bytes.length)));
    }
    return btoa(binary);
  }

  function decodeDataUrl(url) {
    const comma = url.indexOf(",");
    if (!url.startsWith("data:") || comma < 0) throw new Error("读取失败");
    const meta = url.slice(5, comma);
    const body = url.slice(comma + 1);
    const mime = (meta.split(";")[0] || "").trim();
    const isBase64 = /;base64/i.test(meta);
    if (isBase64) {
      let payload = body.replace(/\s/g, "");
      if (payload.includes("%")) {
        try {
          payload = decodeURIComponent(payload);
        } catch {
          // Keep the original payload when it is not URL-encoded.
        }
      }
      return { mime, base64: payload };
    }
    let text = body;
    try {
      text = decodeURIComponent(body);
    } catch {
      text = body;
    }
    return { mime, base64: encodeBase64(new TextEncoder().encode(text)) };
  }

  async function readBlobUrl(url) {
    const response = await fetch(url);
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const mime = (response.headers.get("content-type") || "").split(";")[0].trim();
    return { mime, base64: encodeBase64(bytes) };
  }

  const ordered = [];
  const seen = new Map();
  const seenDocs = new WeakSet();
  let visited = 0;
  const maxNodes = 50000;

  function remember(url, width, height, fromImg, img) {
    const previous = seen.get(url);
    if (!previous) {
      const item = {
        url,
        width: fromImg ? width : null,
        height: fromImg ? height : null,
        fromImg: Boolean(fromImg),
        img: fromImg ? img : null,
      };
      seen.set(url, item);
      ordered.push(item);
      return;
    }
    if (fromImg && img && !previous.img) previous.img = img;
    if (fromImg && (previous.width == null || previous.height == null) && width != null && height != null) {
      previous.width = width;
      previous.height = height;
      previous.fromImg = true;
    }
  }

  function considerBackground(value, base) {
    for (const raw of extractCssUrls(value)) {
      const url = canonical(raw, base);
      if (url) remember(url, null, null, false);
    }
  }

  function considerImage(img, base) {
    if (!img || !img.complete) return;
    const src = img.currentSrc;
    if (!src) return;
    const url = canonical(src, base);
    if (!url) return;
    const width = img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth : null;
    const height = img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalHeight : null;
    remember(url, width, height, true, img);
  }

  function walkElement(el, base, depth) {
    if (!el || el.nodeType !== 1 || visited > maxNodes) return;
    visited += 1;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "IMG") considerImage(el, base);
    if (tag !== "SCRIPT" && tag !== "STYLE" && tag !== "LINK" && tag !== "META" && tag !== "TITLE" && tag !== "BASE") {
      try {
        considerBackground(getComputedStyle(el).backgroundImage, base);
      } catch {
        // Ignore elements whose style cannot be read.
      }
      try {
        const before = getComputedStyle(el, "::before");
        if (before && before.content && before.content !== "none" && before.content !== "normal") {
          considerBackground(before.backgroundImage, base);
        }
      } catch {
        // Pseudo-element style is optional.
      }
      try {
        const after = getComputedStyle(el, "::after");
        if (after && after.content && after.content !== "none" && after.content !== "normal") {
          considerBackground(after.backgroundImage, base);
        }
      } catch {
        // Pseudo-element style is optional.
      }
    }
    if (el.shadowRoot) walkContainer(el.shadowRoot, base, depth);
    if (tag === "IFRAME") {
      try {
        const child = el.contentDocument;
        if (child) walkDocument(child, depth + 1);
      } catch {
        // Cross-origin frames are skipped.
      }
    }
    const children = el.children;
    for (let index = 0; index < children.length; index += 1) {
      walkElement(children[index], base, depth);
    }
  }

  function walkContainer(root, base, depth) {
    const children = root.children;
    if (!children) return;
    for (let index = 0; index < children.length; index += 1) {
      walkElement(children[index], base, depth);
    }
  }

  function walkDocument(doc, depth) {
    if (!doc || depth > 8 || seenDocs.has(doc)) return;
    seenDocs.add(doc);
    const base = doc.baseURI;
    if (doc.documentElement) walkElement(doc.documentElement, base, depth);
  }

  function exportCanvas(img) {
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!width || !height) throw new Error("读取失败");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    context.drawImage(img, 0, 0);
    return decodeDataUrl(canvas.toDataURL("image/png"));
  }

  function keptApi(view) {
    try {
      return view && view.__tigerKeptImages;
    } catch {
      return null;
    }
  }

  walkDocument(document, 0);
  const kept = keptApi(window);
  if (kept && kept.settle) await kept.settle();

  const images = [];
  for (const item of ordered) {
    const local = item.url.startsWith("blob:") || item.url.startsWith("data:");
    const output = {
      url: item.url,
      width: item.width,
      height: item.height,
      local,
      mime: "",
      base64: null,
      readError: null,
    };
    if (local) {
      try {
        let read = null;
        if (item.url.startsWith("data:")) {
          read = decodeDataUrl(item.url);
        } else if (kept && kept.takeBlob) {
          read = await kept.takeBlob(item.url);
        }
        if (!read) {
          try {
            read = await readBlobUrl(item.url);
          } catch (error) {
            if (item.img && item.img.complete && item.img.naturalWidth > 0 && item.img.naturalHeight > 0) {
              read = exportCanvas(item.img);
            } else {
              throw error;
            }
          }
        }
        output.mime = read.mime || "";
        output.base64 = read.base64 || "";
        if (!output.base64) output.readError = "读取失败";
      } catch {
        output.readError = "读取失败";
      }
    }
    images.push(output);
  }

  if (kept && kept.listLoose) {
    const known = images.map((entry) => entry.url);
    const extra = await kept.listLoose(known);
    for (const entry of extra || []) {
      if (!entry || !entry.base64 || !entry.url) continue;
      if (images.some((image) => image.url === entry.url)) continue;
      const local = entry.local || entry.url.startsWith("blob:") || entry.url.startsWith("data:");
      images.push({
        url: entry.url,
        width: null,
        height: null,
        local,
        mime: entry.mime || "",
        base64: entry.base64,
        readError: null,
      });
    }
  }
  return { images };
}
