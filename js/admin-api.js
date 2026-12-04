import * as hub from "../vendor/huggingface-hub-2.18.1.bundle.mjs";

const GITHUB_API = "https://api.github.com";
const GITHUB_REPO = { owner: "D3F4U1T-ccs", repo: "AePlags", branch: "main" };
const HF_REPO = { type: "dataset", name: "Crynixx/AePlags" };
const HF_REPO_NAME = "Crynixx/AePlags";
const RESOURCE_TYPES = ["plugin", "script", "preset", "pack", "installer"];
let catalogWriteQueue = Promise.resolve();

const debugLog = (message, details) => window.AEManagerDebug?.log(message, details);
const debugError = (message, details) => window.AEManagerDebug?.error(message, details);

export const API_CONFIG = { GITHUB_REPO, HF_REPO, HF_REPO_NAME };

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function readErrorMessage(response) {
  try {
    const body = await response.json();
    if (typeof body?.message === "string") return body.message;
    if (typeof body?.error === "string") return body.error;
  } catch (error) {
    // The status remains useful when a service returns a non-JSON response.
  }
  return `${response.status} ${response.statusText || "Request failed"}`;
}

async function githubRequest(path, token, options = {}) {
  const startedAt = performance.now();
  debugLog("GitHub request started", { method: options.method || "GET", path });
  let response;
  try {
    response = await fetch(`${GITHUB_API}${path}`, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(options.headers || {})
      }
    });
  } catch (error) {
    debugError("GitHub network request failed", { method: options.method || "GET", path, message: error?.message });
    throw error;
  }
  debugLog("GitHub response received", { method: options.method || "GET", path, status: response.status, ok: response.ok, elapsedMs: Math.round(performance.now() - startedAt) });
  if (!response.ok) {
    const message = await readErrorMessage(response);
    const code = response.status === 404 ? "NOT_FOUND" : response.status === 409 ? "CONFLICT" : undefined;
    debugError("GitHub request failed", { method: options.method || "GET", path, status: response.status, message });
    throw new ApiError(message, response.status, code);
  }
  return response;
}

function decodeBase64Utf8(value) {
  const normalized = value.replace(/\s/g, "");
  const bytes = Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  return btoa(binary);
}

function isIsoDate(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function isSafeCatalogPath(value) {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split("/").some((part) => !part || part === "." || part === "..");
}

function nextReleaseId(releases) {
  const maximum = (releases || []).reduce((max, release) => {
    const value = Number(String(release?.releaseId || "").replace(/^r/i, ""));
    return Number.isFinite(value) ? Math.max(max, value) : max;
  }, 0);
  return `r${String(maximum + 1).padStart(4, "0")}`;
}

function migrateRelease(release, releases) {
  const candidate = String(release?.releaseId || "");
  const releaseId = /^r\d{4,}$/i.test(candidate) && !releases.some((item) => item.releaseId === candidate) ? candidate : nextReleaseId(releases);
  const createdAt = isIsoDate(release?.createdAt) ? release.createdAt : isIsoDate(release?.publishedAt) ? release.publishedAt : new Date().toISOString();
  const updatedAt = isIsoDate(release?.updatedAt) ? release.updatedAt : createdAt;
  return {
    releaseId,
    sizeBytes: Number.isFinite(Number(release?.sizeBytes ?? release?.size)) ? Math.max(0, Number(release.sizeBytes ?? release.size)) : 0,
    archivePath: release?.archivePath || release?.path || release?.archive,
    downloadUrl: typeof (release?.downloadUrl || release?.url) === "string" ? (release.downloadUrl || release.url) : null,
    manifestFile: typeof release?.manifestFile === "string" ? release.manifestFile : "manifest.json",
    createdAt,
    updatedAt
  };
}

export function migrateCatalogV1ToV2(source) {
  const now = new Date().toISOString();
  const usedIds = new Set();
  const plugins = (Array.isArray(source?.plugins) ? source.plugins : []).map((legacy) => {
    const id = String(legacy?.id || "").trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || usedIds.has(id)) throw new ApiError("The legacy catalog contains an invalid or duplicate resource ID.", 422, "INVALID_CATALOG");
    usedIds.add(id);
    const legacyReleases = Array.isArray(legacy.releases) ? legacy.releases : [];
    const releases = [];
    for (const release of legacyReleases) {
      const migrated = migrateRelease(release, releases);
      if (!isSafeCatalogPath(migrated.archivePath)) throw new ApiError("The legacy catalog contains an unsafe archive path.", 422, "INVALID_CATALOG");
      releases.push(migrated);
    }
    const latestReleaseId = releases.some((release) => release.releaseId === legacy.latestReleaseId)
      ? legacy.latestReleaseId
      : releases.at(-1)?.releaseId || null;
    return {
      id,
      name: typeof legacy.name === "string" ? legacy.name : id,
      type: legacy.type === "cep-extension" ? "plugin" : RESOURCE_TYPES.includes(legacy.type) ? legacy.type : "plugin",
      description: typeof legacy.description === "string" ? legacy.description : "",
      imageUrl: typeof legacy.imageUrl === "string" ? legacy.imageUrl : null,
      createdAt: isIsoDate(legacy.createdAt) ? legacy.createdAt : now,
      updatedAt: isIsoDate(legacy.updatedAt) ? legacy.updatedAt : now,
      latestReleaseId,
      releases
    };
  });
  return { schemaVersion: 2, updatedAt: isIsoDate(source?.updatedAt) ? source.updatedAt : now, plugins };
}

function normalizeCatalogV2(catalog) {
  if (!catalog || typeof catalog !== "object" || Number(catalog.schemaVersion) !== 2 || !Array.isArray(catalog.plugins)) throw new ApiError("plugins.json must contain schemaVersion 2 and a plugins array.", 422, "INVALID_CATALOG");
  const ids = new Set();
  const now = new Date().toISOString();
  const plugins = catalog.plugins.map((resource) => {
    if (!resource || typeof resource !== "object" || typeof resource.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(resource.id) || ids.has(resource.id)) throw new ApiError("plugins.json contains an invalid or duplicate resource ID.", 422, "INVALID_CATALOG");
    if (typeof resource.name !== "string" || !RESOURCE_TYPES.includes(resource.type)) throw new ApiError("plugins.json contains an invalid resource entry.", 422, "INVALID_CATALOG");
    if (resource.imageUrl !== null && resource.imageUrl !== undefined && typeof resource.imageUrl !== "string") throw new ApiError("plugins.json contains an invalid imageUrl.", 422, "INVALID_CATALOG");
    if (!Array.isArray(resource.releases)) throw new ApiError("plugins.json contains an invalid releases array.", 422, "INVALID_CATALOG");
    const releaseIds = new Set();
    const releases = resource.releases.map((release) => {
      const releaseId = String(release?.releaseId || "");
      const createdAt = isIsoDate(release?.createdAt) ? release.createdAt : isIsoDate(release?.publishedAt) ? release.publishedAt : now;
      const updatedAt = isIsoDate(release?.updatedAt) ? release.updatedAt : createdAt;
      const archivePath = release?.archivePath || release?.path || release?.archive;
      const sizeBytes = Number(release?.sizeBytes ?? release?.size);
      if (!release || !/^r\d{4,}$/.test(releaseId) || releaseIds.has(releaseId) || !Number.isFinite(sizeBytes) || sizeBytes < 0 || !isSafeCatalogPath(archivePath)) throw new ApiError("plugins.json contains an invalid release entry. Each release needs releaseId, archivePath, sizeBytes, createdAt, and updatedAt.", 422, "INVALID_CATALOG");
      releaseIds.add(releaseId);
      return { ...release, releaseId, sizeBytes, archivePath, createdAt, updatedAt, manifestFile: typeof release.manifestFile === "string" ? release.manifestFile : "manifest.json", downloadUrl: typeof (release.downloadUrl || release.url) === "string" ? (release.downloadUrl || release.url) : null };
    });
    ids.add(resource.id);
    return {
      id: resource.id,
      name: resource.name,
      type: resource.type,
      description: typeof resource.description === "string" ? resource.description : "",
      imageUrl: resource.imageUrl || null,
      createdAt: isIsoDate(resource.createdAt) ? resource.createdAt : now,
      updatedAt: isIsoDate(resource.updatedAt) ? resource.updatedAt : now,
      latestReleaseId: releases.some((release) => release.releaseId === resource.latestReleaseId) ? resource.latestReleaseId : releases.at(-1)?.releaseId || null,
      releases
    };
  });
  return { schemaVersion: 2, updatedAt: isIsoDate(catalog.updatedAt) ? catalog.updatedAt : now, plugins };
}

export function normalizeCatalog(catalog) {
  return normalizeCatalogV2(catalog);
}

export function allocateReleaseId(resource) {
  return nextReleaseId(resource?.releases || []);
}

export async function verifyConnections(githubToken, hfToken) {
  debugLog("Connection verification started", { githubRepo: `${GITHUB_REPO.owner}/${GITHUB_REPO.repo}`, hfRepo: HF_REPO_NAME });
  let githubUser;
  let repository;
  try {
    const githubUserResponse = await githubRequest("/user", githubToken);
    githubUser = await githubUserResponse.json();
    const repositoryResponse = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}`, githubToken);
    repository = await repositoryResponse.json();
  } catch (error) {
    error.service = "GitHub";
    debugError("GitHub verification failed", { status: error?.status, message: error?.message });
    throw error;
  }
  try {
    const hfUser = await hub.whoAmI({ accessToken: hfToken });
    const hfAccess = await hub.checkRepoAccess({ repo: HF_REPO, accessToken: hfToken });
    const files = await hub.listFiles({ repo: HF_REPO, accessToken: hfToken, recursive: false });
    let hfFileCount = 0;
    for await (const file of files) { hfFileCount += 1; if (hfFileCount >= 1) break; }
    debugLog("Connection verification succeeded", { github: Boolean(githubUser), huggingFace: Boolean(hfUser), hfFileCount });
    return { githubUser, githubRepository: repository, hfUser, hfAccess, hfFileCount, githubWriteHint: Boolean(repository.permissions?.push || repository.permissions?.admin) };
  } catch (error) {
    const wrapped = new ApiError(error?.message || "Hugging Face request failed.", error?.statusCode || error?.status, "HF_ERROR");
    wrapped.service = "Hugging Face";
    throw wrapped;
  }
}

export async function loadCatalog(token) {
  try {
    const response = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/contents/plugins.json?ref=${encodeURIComponent(GITHUB_REPO.branch)}`, token);
    const payload = await response.json();
    const raw = JSON.parse(decodeBase64Utf8(payload.content || ""));
    const schemaVersion = Number(raw?.schemaVersion);
    const hasLegacyReleaseShape = Array.isArray(raw?.plugins) && raw.plugins.some((resource) => (resource?.type === "cep-extension") || (resource?.releases || []).some((release) => !release?.releaseId || release?.version));
    if (schemaVersion === 1 || hasLegacyReleaseShape) {
      const migrated = migrateCatalogV1ToV2(raw);
      return { catalog: migrated, sha: payload.sha || null, exists: true, needsMigration: true, legacyCatalog: raw, migrationPreview: { resourceCount: migrated.plugins.length, releaseCount: migrated.plugins.reduce((sum, resource) => sum + resource.releases.length, 0) } };
    }
    return { catalog: normalizeCatalogV2(raw), sha: payload.sha || null, exists: true, needsMigration: false, migrationPreview: null };
  } catch (error) {
    if (error instanceof ApiError && error.code === "NOT_FOUND") return { catalog: { schemaVersion: 2, updatedAt: new Date().toISOString(), plugins: [] }, sha: null, exists: false, needsMigration: false, migrationPreview: null };
    throw error;
  }
}

export function saveCatalog(token, catalog, sha, message) {
  const write = async () => {
    const normalized = normalizeCatalogV2({ ...catalog, updatedAt: new Date().toISOString() });
    const body = { message, content: encodeBase64Utf8(`${JSON.stringify(normalized, null, 2)}\n`), branch: GITHUB_REPO.branch };
    if (sha) body.sha = sha;
    const response = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/contents/plugins.json`, token, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json();
    return { catalog: normalized, sha: payload.content?.sha || sha || null, commit: payload.commit || null };
  };
  const result = catalogWriteQueue.then(write, write);
  catalogWriteQueue = result.catch(() => undefined);
  return result;
}

export async function listArchivePaths(accessToken) {
  const paths = [];
  const files = await hub.listFiles({ repo: HF_REPO, accessToken, recursive: true });
  for await (const file of files) if (file?.path) paths.push(file.path);
  return paths;
}

export async function uploadArchive(accessToken, path, blob, commitTitle, onProgress) {
  const events = await hub.uploadFilesWithProgress({ repo: HF_REPO, accessToken, files: [{ path, content: blob }], commitTitle, commitDescription: "Published by AE Manager admin dashboard.", useWebWorkers: false });
  let lastEvent = null;
  for await (const event of events) { lastEvent = event; onProgress?.(event); }
  return lastEvent;
}

export async function downloadArchive(accessToken, path) {
  const blob = await hub.downloadFile({ repo: HF_REPO, path, accessToken });
  if (!blob) throw new ApiError("The archive was not found in the Hugging Face Dataset.", 404, "NOT_FOUND");
  return blob;
}

export async function deleteArchive(accessToken, path) {
  return hub.deleteFile({ repo: HF_REPO, accessToken, path });
}
