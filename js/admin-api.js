import * as hub from "../vendor/huggingface-hub-2.18.1.bundle.mjs";

const GITHUB_API = "https://api.github.com";
const GITHUB_REPO = { owner: "D3F4U1T-ccs", repo: "AePlags", branch: "main" };
const HF_REPO = { type: "dataset", name: "Crynixx/AePlags" };
const HF_REPO_NAME = "Crynixx/AePlags";
let catalogWriteQueue = Promise.resolve();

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
    // The response was not JSON; the status remains useful to the caller.
  }
  return `${response.status} ${response.statusText || "Request failed"}`;
}

async function githubRequest(path, token, options = {}) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status, response.status === 404 ? "NOT_FOUND" : undefined);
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
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function isIsoDate(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function isSafeCatalogPath(value) {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split("/").some((part) => part === ".." || part === "");
}

function normalizeCatalog(catalog) {
  if (!catalog || typeof catalog !== "object" || catalog.schemaVersion !== 1 || !Array.isArray(catalog.plugins)) {
    throw new ApiError("plugins.json must contain schemaVersion 1 and a plugins array.", 422, "INVALID_CATALOG");
  }
  const ids = new Set();
  for (const plugin of catalog.plugins) {
    if (!plugin || typeof plugin !== "object" || typeof plugin.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plugin.id) || ids.has(plugin.id)) throw new ApiError("plugins.json contains an invalid or duplicate plugin ID.", 422, "INVALID_CATALOG");
    if (typeof plugin.name !== "string" || typeof plugin.description !== "string" || !["plugin", "script", "preset", "cep-extension", "installer"].includes(plugin.type)) throw new ApiError("plugins.json contains an invalid plugin entry.", 422, "INVALID_CATALOG");
    if (plugin.imageUrl !== null && plugin.imageUrl !== undefined && typeof plugin.imageUrl !== "string") throw new ApiError("plugins.json contains an invalid imageUrl.", 422, "INVALID_CATALOG");
    if (plugin.tags !== undefined && (!Array.isArray(plugin.tags) || plugin.tags.some((tag) => typeof tag !== "string"))) throw new ApiError("plugins.json contains invalid tags.", 422, "INVALID_CATALOG");
    if (!Array.isArray(plugin.releases)) throw new ApiError("plugins.json contains an invalid releases array.", 422, "INVALID_CATALOG");
    const releasePaths = new Set();
    for (const release of plugin.releases) {
      if (!release || typeof release.version !== "string" || !Number.isFinite(Number(release.sizeBytes)) || Number(release.sizeBytes) < 0 || !isSafeCatalogPath(release.archivePath) || releasePaths.has(release.archivePath)) throw new ApiError("plugins.json contains an invalid release entry.", 422, "INVALID_CATALOG");
      if (!Array.isArray(release.aeVersions) || release.aeVersions.some((version) => typeof version !== "string")) throw new ApiError("plugins.json contains invalid After Effects compatibility data.", 422, "INVALID_CATALOG");
      releasePaths.add(release.archivePath);
    }
    ids.add(plugin.id);
  }
  return {
    schemaVersion: 1,
    updatedAt: typeof catalog.updatedAt === "string" ? catalog.updatedAt : new Date().toISOString(),
    plugins: catalog.plugins
  };
}

export async function verifyConnections(githubToken, hfToken) {
  let githubUser;
  let repository;
  try {
    const githubUserResponse = await githubRequest("/user", githubToken);
    githubUser = await githubUserResponse.json();
    const repositoryResponse = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}`, githubToken);
    repository = await repositoryResponse.json();
  } catch (error) {
    error.service = "GitHub";
    throw error;
  }
  let hfUser;
  let hfAccess;
  let hfFileCount = 0;
  try {
    hfUser = await hub.whoAmI({ accessToken: hfToken });
    hfAccess = await hub.checkRepoAccess({ repo: HF_REPO, accessToken: hfToken });
    const files = await hub.listFiles({ repo: HF_REPO, accessToken: hfToken, recursive: false });
    for await (const file of files) {
      hfFileCount += 1;
      if (hfFileCount >= 1) break;
    }
  } catch (error) {
    const wrapped = new ApiError(error?.message || "Hugging Face request failed.", error?.statusCode || error?.status, "HF_ERROR");
    wrapped.service = "Hugging Face";
    throw wrapped;
  }
  return {
    githubUser,
    githubRepository: repository,
    hfUser,
    hfAccess,
    hfFileCount,
    githubWriteHint: Boolean(repository.permissions?.push || repository.permissions?.admin)
  };
}

export async function loadCatalog(token) {
  try {
    const response = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/contents/plugins.json?ref=${encodeURIComponent(GITHUB_REPO.branch)}`, token);
    const payload = await response.json();
    const catalog = normalizeCatalog(JSON.parse(decodeBase64Utf8(payload.content || "")));
    return { catalog, sha: payload.sha || null, exists: true };
  } catch (error) {
    if (error instanceof ApiError && error.code === "NOT_FOUND") {
      return { catalog: { schemaVersion: 1, updatedAt: new Date().toISOString(), plugins: [] }, sha: null, exists: false };
    }
    throw error;
  }
}

export function saveCatalog(token, catalog, sha, message) {
  const write = async () => {
    const normalized = normalizeCatalog({ ...catalog, updatedAt: new Date().toISOString() });
    const body = {
      message,
      content: encodeBase64Utf8(`${JSON.stringify(normalized, null, 2)}\n`),
      branch: GITHUB_REPO.branch
    };
    if (sha) body.sha = sha;
    const response = await githubRequest(`/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/contents/plugins.json`, token, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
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
  for await (const file of files) {
    if (file?.path) paths.push(file.path);
  }
  return paths;
}

export async function uploadArchive(accessToken, path, blob, commitTitle, onProgress) {
  const events = await hub.uploadFilesWithProgress({
    repo: HF_REPO,
    accessToken,
    files: [{ path, content: blob }],
    commitTitle,
    commitDescription: "Published by AE Manager admin dashboard.",
    useWebWorkers: false
  });
  let lastEvent = null;
  for await (const event of events) {
    lastEvent = event;
    onProgress?.(event);
  }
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
