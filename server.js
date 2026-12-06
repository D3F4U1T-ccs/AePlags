const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(ROOT, '.aeplags-data');
const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.json');
const TARGET = { owner: 'D3F4U1T-ccs', repository: 'AePlags', branch: 'main', dataset: 'Crynixx/AePlags', catalogPath: 'plugins.json' };
const sessions = new Map();

function readSavedCredentials() {
  try { return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8')); } catch { return null; }
}

function saveCredentials(credentials) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function clearCredentials() {
  try { fs.rmSync(CREDENTIALS_FILE, { force: true }); } catch {}
}

function cookieValue(request, name) {
  const cookies = String(request.headers.cookie || '').split(';').map(item => item.trim());
  const found = cookies.find(item => item.startsWith(name + '='));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : '';
}

function sendJson(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  response.end(payload);
}

function sendError(response, status, message) { sendJson(response, status, { ok: false, error: message }); }

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 250 * 1024 * 1024) throw new Error('Request is larger than 250 MB.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function remoteJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
  if (!response.ok) {
    const detail = body.message || body.error || text.slice(0, 300) || response.statusText;
    throw new Error(`${response.status}: ${detail}`);
  }
  return body;
}

function githubHeaders(token) {
  return { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' };
}

async function validateCredentials(githubToken, huggingFaceToken) {
  if (!githubToken || !huggingFaceToken) throw new Error('Both GitHub and Hugging Face tokens are required.');
  const githubUser = await remoteJson('https://api.github.com/user', { headers: githubHeaders(githubToken) });
  const repo = await remoteJson(`https://api.github.com/repos/${TARGET.owner}/${TARGET.repository}`, { headers: githubHeaders(githubToken) });
  const canWrite = repo.permissions && (repo.permissions.push || repo.permissions.admin || repo.permissions.maintain);
  if (!canWrite) throw new Error(`GitHub token can read ${TARGET.owner}/${TARGET.repository}, but cannot write to it.`);
  const hfUser = await remoteJson('https://huggingface.co/api/whoami-v2', { headers: { Authorization: `Bearer ${huggingFaceToken}` } });
  await remoteJson(`https://huggingface.co/api/datasets/${TARGET.dataset}`, { headers: { Authorization: `Bearer ${huggingFaceToken}` } });
  return { github: githubUser.login || 'connected', huggingFace: hfUser.name || hfUser.username || 'connected' };
}

function sessionCredentials(request) {
  const sessionId = cookieValue(request, 'aeplags_session');
  return sessions.get(sessionId) || readSavedCredentials();
}

async function getGithubCatalog(credentials) {
  const url = `https://api.github.com/repos/${TARGET.owner}/${TARGET.repository}/contents/${TARGET.catalogPath}?ref=${encodeURIComponent(TARGET.branch)}`;
  try {
    const file = await remoteJson(url, { headers: githubHeaders(credentials.githubToken) });
    const decoded = Buffer.from(String(file.content || '').replace(/\s/g, ''), 'base64').toString('utf8');
    return { items: Array.isArray(JSON.parse(decoded)) ? JSON.parse(decoded) : [], sha: file.sha };
  } catch (error) {
    if (error.message.startsWith('404:')) return { items: [], sha: '' };
    throw error;
  }
}

async function getPublicCatalog() {
  const url = `https://raw.githubusercontent.com/${TARGET.owner}/${TARGET.repository}/${TARGET.branch}/${TARGET.catalogPath}`;
  const response = await fetch(url);
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Public catalog request failed (${response.status}).`);
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

async function putGithubCatalog(credentials, items, sha, message) {
  const url = `https://api.github.com/repos/${TARGET.owner}/${TARGET.repository}/contents/${TARGET.catalogPath}`;
  const body = { message, branch: TARGET.branch, content: Buffer.from(JSON.stringify(items, null, 2), 'utf8').toString('base64') };
  if (sha) body.sha = sha;
  return remoteJson(url, { method: 'PUT', headers: { ...githubHeaders(credentials.githubToken), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function huggingFaceUploadHeaders(token, href) {
  // Only send the HF token to Hugging Face itself, never to presigned S3 URLs.
  let host = '';
  try { host = new URL(href).hostname; } catch {}
  return host.endsWith('huggingface.co') ? { Authorization: `Bearer ${token}` } : {};
}

async function uploadArchive(credentials, zipBuffer, archivePath) {
  const repo = TARGET.dataset.split('/').map(encodeURIComponent).join('/');
  const branch = TARGET.branch;
  const oid = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const size = zipBuffer.length;
  const auth = { Authorization: `Bearer ${credentials.huggingFaceToken}` };

  // 1) Git LFS batch request (correct HF endpoint).
  const batchUrl = `https://huggingface.co/datasets/${repo}.git/info/lfs/objects/batch`;
  const batchRes = await fetch(batchUrl, {
    method: 'POST',
    headers: { ...auth, Accept: 'application/vnd.git-lfs+json', 'Content-Type': 'application/vnd.git-lfs+json' },
    body: JSON.stringify({ operation: 'upload', transfers: ['basic'], objects: [{ oid, size }] })
  });
  const batchText = await batchRes.text();
  if (!batchRes.ok) throw new Error(`Hugging Face LFS batch failed (${batchRes.status}): ${batchText.slice(0, 300)}`);
  const batch = JSON.parse(batchText || '{}');
  const obj = (batch.objects || []).find(item => item.oid === oid) || (batch.objects || [])[0];
  if (obj && obj.error) throw new Error(`Hugging Face LFS error: ${JSON.stringify(obj.error).slice(0, 300)}`);
  const uploadAction = obj && obj.actions && obj.actions.upload;

  // 2) Upload the bytes to the action URL (skipped when the object already exists).
  if (uploadAction && uploadAction.href) {
    const upRes = await fetch(uploadAction.href, {
      method: 'PUT',
      headers: { ...(uploadAction.header || {}), ...huggingFaceUploadHeaders(credentials.huggingFaceToken, uploadAction.href) },
      body: zipBuffer
    });
    if (!upRes.ok) {
      const upText = await upRes.text();
      throw new Error(`Hugging Face LFS upload failed (${upRes.status}): ${upText.slice(0, 300)}`);
    }
  }

  // 3) Commit referencing the LFS object (no inline binary content).
  const commitUrl = `https://huggingface.co/api/datasets/${repo}/commit/${encodeURIComponent(branch)}`;
  const commitRes = await fetch(commitUrl, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: `Upload ${path.basename(archivePath)}`,
      lfsFiles: [{ path: archivePath, oid, algo: 'sha256', size }]
    })
  });
  const commitText = await commitRes.text();
  if (!commitRes.ok) throw new Error(`Hugging Face commit failed (${commitRes.status}): ${commitText.slice(0, 300)}`);

  const pathInRepo = archivePath.split('/').map(encodeURIComponent).join('/');
  return `https://huggingface.co/datasets/${TARGET.dataset}/resolve/${encodeURIComponent(branch)}/${pathInRepo}?download=true`;
}

function safePart(value) { return String(value || 'resource').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'resource'; }

async function publishResource(request, response) {
  const credentials = sessionCredentials(request);
  if (!credentials) return sendError(response, 401, 'Connect to GitHub and Hugging Face first.');
  const data = await readJson(request);
  if (!data.plugin || !data.manifest || !data.zipBase64) return sendError(response, 400, 'Plugin, manifest and ZIP are required.');
  const plugin = data.plugin;
  const archivePath = `plugins/${safePart(plugin.id)}/${safePart(plugin.version)}.zip`;
  const zipBuffer = Buffer.from(data.zipBase64, 'base64');
  const archiveUrl = await uploadArchive(credentials, zipBuffer, archivePath);
  const catalog = await getGithubCatalog(credentials);
  const entry = { ...plugin, archivePath, archiveUrl, manifestPath: 'manifest.json', updatedAt: new Date().toISOString() };
  if (entry.customType === '') delete entry.customType;
  const next = catalog.items.filter(item => item.id !== plugin.id);
  next.push(entry);
  await putGithubCatalog(credentials, next, catalog.sha, `Update plugin ${plugin.name}`);
  fs.writeFileSync(path.join(ROOT, TARGET.catalogPath), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return sendJson(response, 200, { ok: true, archivePath, archiveUrl, catalogCount: next.length });
}

async function handleApi(request, response, pathname) {
  if (request.method === 'GET' && pathname === '/api/session') return sendJson(response, 200, { ok: true, authenticated: Boolean(sessionCredentials(request)), target: TARGET });
  if (request.method === 'GET' && pathname === '/api/catalog') {
    const credentials = sessionCredentials(request);
    try {
      if (!credentials) return sendJson(response, 200, { ok: true, items: await getPublicCatalog() });
      return sendJson(response, 200, { ok: true, ...(await getGithubCatalog(credentials)) });
    } catch (error) { return sendError(response, 502, error.message); }
  }
  if (request.method === 'POST' && pathname === '/api/connect') {
    try {
      const data = await readJson(request);
      const checked = await validateCredentials(data.githubToken, data.huggingFaceToken);
      const credentials = { githubToken: data.githubToken, huggingFaceToken: data.huggingFaceToken, connectedAt: new Date().toISOString() };
      if (data.remember !== false) saveCredentials(credentials);
      const sessionId = crypto.randomBytes(24).toString('hex'); sessions.set(sessionId, credentials);
      return sendJson(response, 200, { ok: true, connected: checked }, { 'Set-Cookie': `aeplags_session=${sessionId}; HttpOnly; SameSite=Lax; Max-Age=2592000; Path=/` });
    } catch (error) { return sendError(response, 401, error.message); }
  }
  if (request.method === 'POST' && pathname === '/api/publish') {
    try { return await publishResource(request, response); } catch (error) { return sendError(response, 502, error.message); }
  }
  if (request.method === 'POST' && pathname === '/api/logout') {
    const sessionId = cookieValue(request, 'aeplags_session'); sessions.delete(sessionId); clearCredentials();
    return sendJson(response, 200, { ok: true }, { 'Set-Cookie': 'aeplags_session=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/' });
  }
  return sendError(response, 404, 'API route not found.');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ttf': 'font/ttf' };
function serveStatic(request, response, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = path.resolve(ROOT, '.' + requested);
  if (!file.startsWith(ROOT) || file.startsWith(DATA_DIR)) return sendError(response, 403, 'Forbidden.');
  fs.readFile(file, (error, content) => { if (error) return sendError(response, error.code === 'ENOENT' ? 404 : 500, error.message); response.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' }); response.end(content); });
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url.pathname);
    if (request.method !== 'GET' && request.method !== 'HEAD') return sendError(response, 405, 'Method not allowed.');
    return serveStatic(request, response, url.pathname);
  } catch (error) { return sendError(response, 500, error.message); }
});

server.listen(PORT, '127.0.0.1', () => console.log(`AE Plags local server: http://127.0.0.1:${PORT}`));
