export function extFromMime(mime) {
  if (!mime) return "";
  const clean = String(mime).split(";")[0].trim().toLowerCase();
  if (!clean) return "";
  if (clean === "image/jpeg" || clean === "image/jpg" || clean === "image/pjpeg") return "jpg";
  if (clean === "image/svg+xml") return "svg";
  const slash = clean.indexOf("/");
  if (slash < 0) return "";
  return clean.slice(slash + 1).replace(/[\\/:*?"<>|\s]/g, "");
}

export function splitExtension(filename) {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return { stem: filename, ext: "" };
  const ext = filename.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,8}$/.test(ext)) return { stem: filename, ext: "" };
  return { stem: filename.slice(0, dot), ext };
}

function sanitizeStem(value, fallback) {
  let stem = String(value || "");
  stem = stem.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  stem = stem.replace(/\s+/g, " ").trim();
  stem = stem.replace(/^\.+/g, "");
  stem = stem.replace(/[. ]+$/g, "");
  if (!stem) stem = fallback;
  return stem;
}

export function fileNameFromHttpUrl(url, mime) {
  let base = "image";
  try {
    const pathname = new URL(url).pathname;
    const segment = pathname.split("/").filter(Boolean).pop() || "";
    if (segment) {
      try {
        base = decodeURIComponent(segment);
      } catch {
        base = segment;
      }
    }
  } catch {
    base = "image";
  }
  base = sanitizeStem(base, "image");
  const parts = splitExtension(base);
  let filename = base;
  const mimeExt = extFromMime(mime);
  const currentExt = parts.ext.toLowerCase();
  if (mimeExt && (!currentExt || currentExt === "bin")) {
    filename = `${parts.stem || "image"}.${mimeExt}`;
  }
  if (filename.length > 180) {
    const cut = splitExtension(filename);
    const extPart = cut.ext ? `.${cut.ext}` : "";
    filename = `${cut.stem.slice(0, Math.max(1, 180 - extPart.length))}${extPart}`;
  }
  return filename;
}

export function fileNameFromTitle(title, index, mime) {
  let stem = sanitizeStem(title, "图片");
  if (stem.length > 40) stem = sanitizeStem(stem.slice(0, 40), "图片");
  const ext = extFromMime(mime) || "bin";
  return `${stem}-${index}.${ext}`;
}

export function uniqueName(filename, used) {
  const { stem, ext } = splitExtension(filename);
  const extPart = ext ? `.${ext}` : "";
  if (!used.has(filename)) {
    used.add(filename);
    return filename;
  }
  let n = 2;
  let candidate = `${stem}-${n}${extPart}`;
  while (used.has(candidate)) {
    n += 1;
    candidate = `${stem}-${n}${extPart}`;
  }
  used.add(candidate);
  return candidate;
}
