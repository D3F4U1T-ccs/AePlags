const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10000;

function assertZipAvailable() {
  if (!window.zip?.ZipReader || !window.zip?.ZipWriter) throw new Error("The local ZIP processing library is unavailable.");
}

export function normalizeArchivePath(path, allowDirectory = false) {
  const raw = String(path || "").replace(/\\/g, "/");
  const withoutTrailing = raw.replace(/\/+$/, "");
  if (!withoutTrailing || withoutTrailing.startsWith("/") || /^[A-Za-z]:/.test(withoutTrailing)) throw new Error(`Unsafe archive path: ${path}`);
  const parts = withoutTrailing.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error(`Unsafe archive path: ${path}`);
  return `${parts.join("/")}${allowDirectory && raw.endsWith("/") ? "/" : ""}`;
}

function entryPath(entry) {
  return normalizeArchivePath(entry.filename, Boolean(entry.directory)).replace(/\/$/, "");
}

function createFileEntry(file, path) {
  return { filename: normalizeArchivePath(path), directory: false, size: file.size, file, getData: async () => file };
}

function addImplicitDirectories(entries) {
  const byPath = new Map(entries.map((entry) => [entry.filename.replace(/\/$/, ""), entry]));
  for (const entry of [...entries]) {
    const parts = entry.filename.split("/");
    parts.pop();
    for (let index = 1; index <= parts.length; index += 1) {
      const directoryPath = parts.slice(0, index).join("/");
      if (!byPath.has(directoryPath)) {
        const directory = { filename: directoryPath, directory: true, size: 0, getData: async () => null };
        byPath.set(directoryPath, directory);
        entries.push(directory);
      }
    }
  }
  return entries.sort((left, right) => left.filename.localeCompare(right.filename, undefined, { numeric: true }) || Number(left.directory) - Number(right.directory));
}

export async function inspectZip(file) {
  assertZipAvailable();
  if (!file || !/\.zip$/i.test(file.name || "")) throw new Error("Select a file with a .zip extension.");
  if (!file.size) throw new Error("The selected ZIP archive is empty.");
  if (file.size > MAX_ARCHIVE_BYTES) throw new Error("This archive is larger than the 512 MB browser processing limit.");
  const reader = new window.zip.ZipReader(new window.zip.BlobReader(file));
  try {
    const rawEntries = await reader.getEntries();
    if (!rawEntries.length) throw new Error("The ZIP archive contains no entries.");
    if (rawEntries.length > MAX_ARCHIVE_ENTRIES) throw new Error("This archive contains too many entries for safe browser inspection.");
    const entries = rawEntries.map((entry) => ({ ...entry, filename: entryPath(entry), directory: Boolean(entry.directory), size: Number(entry.uncompressedSize || 0), getData: (...args) => entry.getData(...args) }));
    return { file, sourceName: file.name, reader, entries: addImplicitDirectories(entries), containsManifest: entries.some((entry) => !entry.directory && entry.filename === "manifest.json"), close: () => reader.close() };
  } catch (error) {
    await reader.close().catch(() => undefined);
    throw new Error(`The ZIP archive could not be inspected: ${error.message || "malformed archive"}`);
  }
}

export function inspectFiles(fileList, sourceName = "Selected files") {
  const files = Array.from(fileList || []);
  if (!files.length) throw new Error("Select at least one file.");
  const seen = new Set();
  const entries = files.map((file) => {
    const path = file.webkitRelativePath || file.name;
    const normalized = normalizeArchivePath(path);
    if (seen.has(normalized)) throw new Error(`Two selected files have the same relative path: ${normalized}`);
    seen.add(normalized);
    return createFileEntry(file, normalized);
  });
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > MAX_ARCHIVE_BYTES) throw new Error("The selected files are larger than the 512 MB browser processing limit.");
  return { file: null, sourceName, reader: null, entries: addImplicitDirectories(entries), containsManifest: entries.some((entry) => entry.filename === "manifest.json"), close: async () => undefined };
}

export function getPackageRootCandidates(inspection) {
  const directories = inspection.entries.filter((entry) => entry.directory).map((entry) => entry.filename).filter(Boolean);
  return [".", ...directories.filter((path, index, all) => all.indexOf(path) === index).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))];
}

export function getManifestPath(packageRoot) {
  return packageRoot === "." ? "manifest.json" : `${packageRoot}/manifest.json`;
}

export async function readEntryBlob(entry) {
  if (!entry || entry.directory) return null;
  const blob = await entry.getData(new window.zip.BlobWriter());
  return blob instanceof Blob ? blob : new Blob([blob]);
}

export async function readZipText(inspection, filename) {
  const entry = inspection.entries.find((candidate) => !candidate.directory && candidate.filename === filename);
  if (!entry) return null;
  const blob = await readEntryBlob(entry);
  return blob.text();
}

export async function buildArchive(inspection, manifest, options = {}, onProgress) {
  assertZipAvailable();
  const writer = new window.zip.ZipWriter(new window.zip.BlobWriter("application/zip"));
  const packageRoot = options.packageRoot || ".";
  const authoritativeManifest = getManifestPath(packageRoot);
  const entries = inspection.entries.filter((entry) => {
    if (entry.filename === "manifest.json" || entry.filename === authoritativeManifest) return false;
    return options.shouldInclude ? options.shouldInclude(entry) : true;
  });
  const total = entries.length + 1;
  let totalBytes = 0;
  let processedBytes = 0;
  for (const entry of entries) totalBytes += Number(entry.size || entry.file?.size || 0);
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.directory) await writer.add(`${entry.filename}/`, null);
      else {
        const blob = await readEntryBlob(entry);
        await writer.add(entry.filename, new window.zip.BlobReader(blob));
        processedBytes += Number(entry.size || entry.file?.size || blob.size || 0);
      }
      onProgress?.({ current: index + 1, total, stage: "archive", bytesProcessed: processedBytes, totalBytes });
    }
    const manifestBlob = new Blob([JSON.stringify(manifest, null, 2) + "\n"], { type: "application/json" });
    await writer.add("manifest.json", new window.zip.BlobReader(manifestBlob));
    onProgress?.({ current: total, total, stage: "manifest", bytesProcessed: totalBytes, totalBytes });
    return await writer.close();
  } catch (error) {
    await writer.close().catch(() => undefined);
    throw error;
  } finally {
    await inspection.close?.();
  }
}

export function getArchiveLimit() {
  return { maxBytes: MAX_ARCHIVE_BYTES, maxEntries: MAX_ARCHIVE_ENTRIES };
}
