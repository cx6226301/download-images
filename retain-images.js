// MAIN world, document_start. Keeps image bytes the page already produced.
// Does not request URLs. Revoked blob URLs stay revoked; only our copy remains.
(function installTigerRetain() {
  if (window.__tigerKeptImages) return;

  const blobs = new Map();
  const loose = new Map();
  const inflight = new Set();

  function sniff(bytes) {
    if (!bytes || bytes.length < 12) return "";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return "image/webp";
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    return "";
  }

  function absolute(url) {
    try {
      const parsed = new URL(url, location.href);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") parsed.hash = "";
      return parsed.href;
    } catch {
      return String(url || "");
    }
  }

  function shouldRead(contentType, url) {
    const type = String(contentType || "").split(";")[0].trim().toLowerCase();
    if (type.startsWith("image/")) return true;
    if (type === "application/octet-stream" || type === "binary/octet-stream" || type === "application/binary") return true;
    let path = "";
    try {
      path = new URL(url, location.href).pathname.toLowerCase();
    } catch {
      path = String(url || "").toLowerCase();
    }
    if (/\.(jpe?g|png|gif|webp|bmp|bin)$/.test(path)) return true;
    return !type;
  }

  function track(promise) {
    const job = Promise.resolve(promise).then(() => {}, () => {});
    inflight.add(job);
    job.then(() => inflight.delete(job));
    return job;
  }

  function keep(url, bytes) {
    const mime = sniff(bytes);
    if (!mime) return;
    const copy = new Uint8Array(bytes);
    const record = { url: absolute(url), mime, bytes: copy };
    if (record.url.startsWith("blob:")) blobs.set(record.url, record);
    else if (record.url) loose.set(record.url, record);
  }

  function encodeBase64(bytes) {
    let binary = "";
    const step = 8192;
    for (let index = 0; index < bytes.length; index += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, Math.min(index + step, bytes.length)));
    }
    return btoa(binary);
  }

  function sameBytes(left, right) {
    if (!left || !right || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }

  // Some readers XHR a JPEG, decrypt the scan data in place, then
  // createObjectURL the result. The raw body stays a JPEG of the same
  // length and the same header, but the picture is incomplete. The blob
  // is the image that was shown. Do not list that raw body beside the blob.
  function rawBodyOfBlob(record) {
    const prefix = 4096;
    if (!record || record.bytes.length < prefix) return false;
    for (const blob of blobs.values()) {
      if (blob.bytes.length !== record.bytes.length || blob.bytes.length < prefix) continue;
      let matched = true;
      for (let index = 0; index < prefix; index += 1) {
        if (blob.bytes[index] !== record.bytes[index]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
    return false;
  }

  const originalCreate = URL.createObjectURL;
  URL.createObjectURL = function createObjectURL(object) {
    const url = originalCreate.call(URL, object);
    if (object instanceof Blob) {
      track(object.arrayBuffer().then((buffer) => {
        keep(url, new Uint8Array(buffer));
      }));
    }
    return url;
  };

  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = function revokeObjectURL(url) {
    return originalRevoke.call(URL, url);
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function open(method, url) {
    this.__tigerUrl = absolute(url);
    return originalOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function send() {
    this.addEventListener("load", function onLoad() {
      try {
        let type = "";
        try {
          type = this.getResponseHeader("content-type") || "";
        } catch {
          type = "";
        }
        const url = this.__tigerUrl || "";
        if (!shouldRead(type, url)) return;
        if (this.responseType === "arraybuffer" && this.response) {
          keep(url, new Uint8Array(this.response));
        } else if (this.responseType === "blob" && this.response && typeof this.response.arrayBuffer === "function") {
          track(this.response.arrayBuffer().then((buffer) => {
            keep(url, new Uint8Array(buffer));
          }));
        }
      } catch {
        // Ignore responses the page does not expose.
      }
    });
    return originalSend.apply(this, arguments);
  };

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function fetch() {
      return originalFetch.apply(this, arguments).then((response) => {
        try {
          const url = response.url || "";
          const type = response.headers ? response.headers.get("content-type") : "";
          if (shouldRead(type, url)) {
            track(response.clone().arrayBuffer().then((buffer) => {
              keep(url, new Uint8Array(buffer));
            }));
          }
        } catch {
          // A body that cannot be cloned is left untouched.
        }
        return response;
      });
    };
  }

  const consumed = [];

  async function settle() {
    while (inflight.size) {
      await Promise.all(Array.from(inflight));
    }
  }

  window.__tigerKeptImages = {
    async settle() {
      await settle();
    },
    async takeBlob(url) {
      await settle();
      const record = blobs.get(url);
      if (!record) return null;
      consumed.push(record.bytes);
      return { mime: record.mime, base64: encodeBase64(record.bytes) };
    },
    async listLoose(knownUrls) {
      await settle();
      const known = new Set(knownUrls || []);
      const out = [];
      function emit(record, local) {
        if (!record || known.has(record.url)) return;
        if (!local && rawBodyOfBlob(record)) return;
        if (consumed.some((bytes) => sameBytes(bytes, record.bytes))) return;
        consumed.push(record.bytes);
        known.add(record.url);
        out.push({
          url: record.url,
          mime: record.mime,
          base64: encodeBase64(record.bytes),
          local: Boolean(local),
        });
      }
      for (const record of loose.values()) emit(record, false);
      for (const record of blobs.values()) emit(record, true);
      return out;
    },
  };
})();
