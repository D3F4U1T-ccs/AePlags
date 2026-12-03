const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10000;

function assertZipAvailable() {
  if (!window.zip?.ZipReader || !window.zip?.ZipWriter) throw new Error("The local ZIP processing library is unavailable.");
}

function isUnsafePath(path) {
  const normalized = String(path || "").replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return true;
  const parts = normalized.split("/");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.some((part) => part === ".." || part === "");
}

function validateArchivePath(path) {
  if (isUnsafePath(path)) throw new Error(`Unsafe archive path: ${path}`);
}

export async function inspectZip(file) {
  assertZipAvailable();
  if (!file || !/\.zip$/i.test(file.name || "")) throw new Error("Select a file with a .zip extension.");
  if (!file.size) throw new Error("The selected ZIP archive is empty.");
  if (file.size > MAX_ARCHIVE_BYTES) throw new Error("This archive is larger than the 512 MB browser processing limit.");
  const reader = new window.zip.ZipReader(new window.zip.BlobReader(file));
  try {
    const entries = await reader.getEntries();
    if (!entries.length) throw new Error("The ZIP archive contains no entries.");
    if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error("This archive contains too many entries for safe browser inspection.");
    entries.forEach((entry) => validateArchivePath(entry.filename));
    return {
      file,
      reader,
      entries,
      containsManifest: entries.some((entry) => !entry.directory && entry.filename === "manifest.json")
    };
  } catch (error) {
    await reader.close().catch(() => undefined);
    throw new Error(`The ZIP archive could not be inspected: ${error.message || "malformed archive"}`);
  }
}

export async function readZipText(inspection, filename) {
  const entry = inspection.entries.find((candidate) => !candidate.directory && candidate.filename === filename);
  if (!entry) return null;
  const blob = await entry.getData(new window.zip.BlobWriter("text/plain"));
  return await blob.text();
}

export async function buildArchive(inspection, manifest, replaceManifest, onProgress) {
  assertZipAvailable();
  const writer = new window.zip.ZipWriter(new window.zip.BlobWriter("application/zip"));
  const entries = inspection.entries.filter((entry) => !(replaceManifest && entry.filename === "manifest.json"));
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.directory) {
        await writer.add(entry.filename, null);
      } else {
        const blob = await entry.getData(new window.zip.BlobWriter());
        await writer.add(entry.filename, new window.zip.BlobReader(blob));
      }
      onProgress?.({ current: index + 1, total: entries.length + 1, stage: "archive" });
    }
    const manifestBlob = new Blob([JSON.stringify(manifest, null, 2) + "\n"], { type: "application/json" });
    await writer.add("manifest.json", new window.zip.BlobReader(manifestBlob));
    onProgress?.({ current: entries.length + 1, total: entries.length + 1, stage: "manifest" });
    return await writer.close();
  } catch (error) {
    await writer.close().catch(() => undefined);
    throw error;
  } finally {
    await inspection.reader.close().catch(() => undefined);
  }
}

export function getArchiveLimit() {
  return { maxBytes: MAX_ARCHIVE_BYTES, maxEntries: MAX_ARCHIVE_ENTRIES };
}
