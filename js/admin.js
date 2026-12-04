import {
  API_CONFIG,
  ApiError,
  allocateReleaseId,
  downloadArchive,
  listArchivePaths,
  loadCatalog,
  saveCatalog,
  uploadArchive,
  verifyConnections
} from "./admin-api.js";
import { buildArchive, getManifestPath, getPackageRootCandidates, inspectFiles, inspectZip, readZipText } from "./admin-zip.js";
import { createManifest, DESTINATIONS, DESTINATION_IDS, destinationName, installerTypeForPath, isInstallerFile, migrateManifestToV2, normalizeRelativePath, pathIsInside, RESOURCE_TYPES } from "./manifest-v2.js";

(function () {
  "use strict";

  const state = {
    githubToken: null, hfToken: null, catalog: null, catalogSha: null, migrationPending: false, migrationPreview: null,
    mode: "create", currentResource: null, currentRelease: null, inspection: null, sourceMode: "zip", packageRoot: ".",
    assignments: new Map(), steps: [], manifestExtras: {}, expanded: new Set(), operation: null, busy: false, pendingCatalogSync: null,
    upload: null
  };
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const t = (key) => window.AEManagerI18n.getText(key);
  const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const debugLog = (message, details) => window.AEManagerDebug?.log(message, details);

  // Собственные подписи (чтобы не трогать translations.js)
  const LABELS = {
    setRoot: { en: "Set as package root", ru: "Сделать корнем пакета" },
    resetRoot: { en: "Use archive root (.)", ru: "Корень архива (.)" },
    rootLabel: { en: "Current package root:", ru: "Текущий корень пакета:" },
    rootHint: { en: "Right-click a folder in the explorer (or press ⋯) and choose “Set as package root”.", ru: "Нажми ПКМ на папку в проводнике (или кнопку ⋯) и выбери «Сделать корнем пакета»." },
    rootBadge: { en: "ROOT", ru: "КОРЕНЬ" },
    archiveRoot: { en: "archive root (.)", ru: "корень архива (.)" }
  };
  const lt = (key) => LABELS[key][document.documentElement.lang === "ru" ? "ru" : "en"];

  let contextMenuOpen = false;
  let lastEscapeClose = 0;

  /* ───────────── helpers ───────────── */

  function formatBytes(size) {
    if (!Number.isFinite(Number(size)) || Number(size) < 0) return "—";
    const value = Number(size);
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1048576).toFixed(value < 10485760 ? 1 : 0)} MB`;
    return `${(value / 1073741824).toFixed(1)} GB`;
  }
  function formatDate(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(document.documentElement.lang || "en", { dateStyle: "medium" }).format(date); }
  function slugify(value) { return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80); }
  function isValidId(value) { return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value); }
  function validImage(value) { if (!value) return true; try { return new URL(value).protocol === "https:"; } catch (error) { return false; } }
  function humanError(error) {
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) return error.service === "GitHub" ? t("form.githubPermission") : error.service === "Hugging Face" ? t("form.hfPermission") : t("form.networkError");
      if (error.code === "INVALID_CATALOG") return error.message;
    }
    return error?.message || t("form.networkError");
  }
  function replaceTokens(text, values) { return Object.entries(values).reduce((result, [key, value]) => result.replaceAll(`{${key}}`, String(value)), text); }

  function showAlert(message, kind = "info", action) {
    const alert = $("#dashboard-alert"); if (!alert) return;
    alert.hidden = false; alert.classList.toggle("is-error", kind === "error"); alert.replaceChildren(make("span", "alert-text", message));
    if (action) { const button = make("button", "text-button", action.label); button.type = "button"; button.addEventListener("click", action.handler); alert.append(button); }
  }
  function clearAlert() { const alert = $("#dashboard-alert"); if (alert) { alert.hidden = true; alert.replaceChildren(); } }
  function setBusy(button, busy) { if (!button) return; button.disabled = busy; button.setAttribute("aria-busy", String(busy)); }
  function updatePasswordToggle(toggle, input) {
    const visible = input.type === "text";
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.setAttribute("aria-label", t(visible ? "admin.tokenVisibilityShown" : "admin.tokenVisibilityHidden"));
    const label = toggle.querySelector("[data-toggle-label]");
    if (label) label.textContent = t(visible ? label.dataset.hideKey : label.dataset.showKey);
  }
  function bindPasswordToggles() {
    $$("[data-password-toggle]").forEach((toggle) => {
      const input = document.getElementById(toggle.dataset.passwordToggle);
      if (!input || toggle.dataset.bound) return;
      toggle.dataset.bound = "true";
      updatePasswordToggle(toggle, input);
      toggle.addEventListener("click", () => { input.type = input.type === "password" ? "text" : "password"; updatePasswordToggle(toggle, input); });
    });
  }

  function confirmAction(message, title = "Confirm action") {
    const dialog = $("#confirm-dialog"); if (!dialog) return Promise.resolve(false);
    $("#confirm-title").textContent = title; $("#confirm-message").textContent = message;
    return new Promise((resolve) => {
      const accept = $("#confirm-accept"); const cancel = $("#confirm-cancel");
      const finish = (result) => { accept.removeEventListener("click", yes); cancel.removeEventListener("click", no); dialog.removeEventListener("cancel", no); if (dialog.open) dialog.close(); resolve(result); };
      const yes = () => finish(true); const no = () => finish(false);
      accept.addEventListener("click", yes); cancel.addEventListener("click", no); dialog.addEventListener("cancel", no); dialog.showModal();
    });
  }

  /* ───────────── connection / catalog ───────────── */

  async function connect() {
    const githubToken = $("#github-token").value.trim(); const hfToken = $("#hf-token").value.trim();
    const status = $("#form-status"); const button = $("#admin-form button[type=submit]");
    if (!githubToken || !hfToken) { status.textContent = t("form.enterBothTokens"); return; }
    setBusy(button, true); status.textContent = t("form.verifying");
    try {
      await verifyConnections(githubToken, hfToken);
      state.githubToken = githubToken; state.hfToken = hfToken;
      $("#login-view").hidden = true; $("#dashboard-view").hidden = false;
      await refreshCatalog(); window.scrollTo(0, 0);
    } catch (error) { status.textContent = humanError(error); } finally { setBusy(button, false); }
  }
  function disconnect() {
    state.githubToken = null; state.hfToken = null; state.catalog = null; state.catalogSha = null;
    state.migrationPending = false; state.migrationPreview = null; state.pendingCatalogSync = null;
    $("#github-token").value = ""; $("#hf-token").value = "";
    $("#login-view").hidden = false; $("#dashboard-view").hidden = true; $("#upload-manager").hidden = true; clearAlert();
  }

  async function refreshCatalog() {
    $("#catalog-loading").hidden = false; clearAlert();
    try {
      const result = await loadCatalog(state.githubToken);
      state.catalog = result.catalog; state.catalogSha = result.sha; state.migrationPending = Boolean(result.needsMigration); state.migrationPreview = result.migrationPreview;
      renderDashboard();
      if (state.migrationPending) showMigration(result.migrationPreview);
    } catch (error) { state.catalog = null; renderDashboard(); showAlert(humanError(error), "error"); } finally { $("#catalog-loading").hidden = true; }
  }
  function showMigration(preview = state.migrationPreview) {
    const dialog = $("#migration-dialog");
    const p = preview || {};
    const resources = p.resourceCount ?? p.resources ?? 0;
    const releases = p.releaseCount ?? p.releases ?? 0;
    // Передаём оба варианта имён плейсхолдеров, чтобы строка в translations.js заполнилась в любом случае
    $("#migration-preview").textContent = replaceTokens(t("migration.preview"), { resources, releases, resourceCount: resources, releaseCount: releases });
    if (!dialog.open) dialog.showModal();
  }
  async function confirmMigration() {
    if (!state.catalog || !state.migrationPending) return;
    setBusy($("#migration-confirm"), true);
    try {
      const result = await saveCatalog(state.githubToken, state.catalog, state.catalogSha, "Migrate catalog to schema V2");
      state.catalog = result.catalog; state.catalogSha = result.sha; state.migrationPending = false; state.migrationPreview = null;
      $("#migration-dialog").close(); renderDashboard(); showAlert(t("dashboard.catalogSaved"));
    } catch (error) { showAlert(humanError(error), "error"); } finally { setBusy($("#migration-confirm"), false); }
  }

  /* ───────────── dashboard ───────────── */

  function latestRelease(resource) { return resource?.releases?.find((release) => release.releaseId === resource.latestReleaseId) || [...(resource?.releases || [])].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))[0] || null; }
  function renderStats() {
    const resources = state.catalog?.plugins || [];
    $("[data-stat=resources]").textContent = String(resources.length);
    RESOURCE_TYPES.forEach((type) => { const node = $(`[data-stat="${type}"]`); if (node) node.textContent = String(resources.filter((resource) => resource.type === type).length); });
  }
  function createImage(resource, className = "plugin-image") {
    const wrap = make("div", className);
    if (resource.imageUrl) {
      const image = make("img"); image.src = resource.imageUrl; image.alt = resource.name || "";
      image.addEventListener("error", () => { image.remove(); wrap.append(make("span", "image-fallback", "✦")); }, { once: true });
      wrap.append(image);
    } else wrap.append(make("span", "image-fallback", "✦"));
    return wrap;
  }
  function createAction(label, action, resource, release) {
    const button = make("button", `action-button${action === "remove" ? " is-danger" : ""}`, label);
    button.type = "button"; button.dataset.action = action; button.dataset.resourceId = resource.id;
    if (release) button.dataset.releaseId = release.releaseId;
    return button;
  }
  function renderCard(resource) {
    const card = make("article", "plugin-card"); card.append(createImage(resource));
    const body = make("div", "plugin-card-body"); const titleRow = make("div", "plugin-card-title-row");
    titleRow.append(make("h3", null, resource.name), make("span", "type-badge", t(`types.${resource.type}`)));
    body.append(titleRow); body.append(make("p", "plugin-description", resource.description || ""));
    const release = latestRelease(resource); const meta = make("div", "plugin-meta");
    [[t("actions.releases"), String(resource.releases?.length || 0)], [t("actions.archive"), release ? formatBytes(release.sizeBytes) : t("actions.noRelease")], [t("actions.latest"), release?.releaseId || "—"], [t("actions.updated"), formatDate(resource.updatedAt)]]
      .forEach(([label, value]) => { const item = make("div", "meta-item"); item.append(make("small", null, label), make("span", null, value)); meta.append(item); });
    body.append(meta);
    const actions = make("div", "plugin-actions");
    if (release) actions.append(createAction(t("actions.edit"), "edit", resource, release));
    actions.append(createAction(t("actions.addRelease"), "new-release", resource));
    actions.append(createAction(t("actions.removeCatalog"), "remove", resource));
    body.append(actions);
    const releaseList = make("div", "release-list-inline");
    (resource.releases || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).forEach((item) => {
      const row = make("div", "release-inline");
      row.append(make("span", null, item.releaseId), make("small", null, `${formatDate(item.createdAt)} · ${formatBytes(item.sizeBytes)}`));
      row.append(createAction(t("actions.editRelease"), "edit", resource, item)); releaseList.append(row);
    });
    if (resource.releases?.length) body.append(releaseList);
    card.append(body); return card;
  }
  function filteredResources() {
    const query = $("#catalog-search").value.trim().toLowerCase(); const type = $("#type-filter").value; const sort = $("#sort-filter").value;
    const resources = (state.catalog?.plugins || []).filter((resource) => (!query || `${resource.name} ${resource.description} ${resource.id}`.toLowerCase().includes(query)) && (type === "all" || resource.type === type));
    return resources.sort((a, b) => sort === "name" ? a.name.localeCompare(b.name) : sort === "created" ? new Date(b.createdAt) - new Date(a.createdAt) : sort === "size" ? (latestRelease(b)?.sizeBytes || 0) - (latestRelease(a)?.sizeBytes || 0) : new Date(b.updatedAt) - new Date(a.updatedAt));
  }
  function renderCatalog() {
    const grid = $("#catalog-grid"); grid.replaceChildren(); const resources = filteredResources();
    $("#empty-state").hidden = Boolean(state.catalog?.plugins?.length);
    if (!resources.length && state.catalog?.plugins?.length) grid.append(make("div", "no-results", t("dashboard.noResults")));
    resources.forEach((resource) => grid.append(renderCard(resource)));
  }
  function renderDashboard() {
    renderStats(); renderCatalog();
    $("#add-resource-button").disabled = !state.catalog || state.migrationPending;
    $("#empty-add-button").disabled = !state.catalog || state.migrationPending;
  }

  /* ───────────── builder ───────────── */

  function resetBuilder() {
    closeContextMenu();
    state.currentResource = null; state.currentRelease = null; state.mode = "create"; state.assignments = new Map(); state.steps = []; state.manifestExtras = {};
    state.packageRoot = "."; state.expanded = new Set(); state.inspection?.close?.(); state.inspection = null; state.operation = null;
    $("#resource-form").reset(); $("#resource-name").disabled = false; $("#resource-type").disabled = false; $("#resource-image-url").disabled = false;
    $("#source-zip").value = ""; $("#source-folder").value = ""; $("#source-files").value = "";
    $("#package-section").hidden = true; $("#explorer-section").hidden = true; $("#steps-section").hidden = true; $("#source-summary").hidden = true; $("#form-error").hidden = true;
    $("#manifest-preview").textContent = "{}"; $("#publish-button-label").textContent = t("builder.publish"); setSourceMode("zip");
  }
  function getInfo() { const name = $("#resource-name").value.trim(); return { id: state.currentResource?.id || slugify(name), name, type: $("#resource-type").value, description: $("#resource-description").value.trim(), imageUrl: $("#resource-image-url").value.trim() || null }; }
  function setImagePreview(value) {
    const image = $("#image-preview"); const fallback = $("#image-preview-fallback");
    if (value && validImage(value)) { image.src = value; image.alt = $("#resource-name").value; image.hidden = false; fallback.hidden = true; image.onerror = () => { image.hidden = true; fallback.hidden = false; }; }
    else { image.hidden = true; fallback.hidden = false; }
  }
  function setSourceMode(mode) {
    state.sourceMode = mode;
    $$(".source-tab").forEach((button) => button.classList.toggle("is-active", button.dataset.sourceMode === mode));
    $("#zip-source-wrap").hidden = mode !== "zip"; $("#folder-source-wrap").hidden = mode !== "folder"; $("#files-source-wrap").hidden = mode !== "files";
  }

  // Раскрываем только верхний уровень, чтобы большой пак не превращался в километровую простыню
  function topLevelExpanded() { return new Set(state.inspection.entries.filter((entry) => entry.directory && !entry.filename.includes("/")).map((entry) => entry.filename)); }
  function expandPath(path) {
    if (!path || path === ".") return;
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) state.expanded.add(parts.slice(0, index).join("/"));
  }

  async function inspectSource(fileList, sourceName, zip = false) {
    if (!fileList?.length) return;
    try {
      state.inspection?.close?.(); $("#form-error").hidden = true;
      setUploadPhase("reading", { resource: $("#resource-name").value || "Resource", source: sourceName });
      state.inspection = zip ? await inspectZip(fileList[0]) : inspectFiles(fileList, sourceName);
      // Новый источник — начинаем конфигурацию с нуля
      state.assignments = new Map(); state.steps = []; state.manifestExtras = {}; state.packageRoot = ".";
      state.expanded = topLevelExpanded();
      $("#source-summary").hidden = false; $("#source-name").textContent = state.inspection.sourceName || sourceName;
      $("#source-size").textContent = formatBytes(state.inspection.file?.size || state.inspection.entries.reduce((sum, entry) => sum + (entry.file?.size || 0), 0));
      $("#source-entry-count").textContent = `${state.inspection.entries.filter((entry) => !entry.directory).length} files`;
      $("#package-section").hidden = false; $("#explorer-section").hidden = false; $("#steps-section").hidden = false;
      await preparePackageRoot(); setUploadPhase(null);
    } catch (error) {
      state.inspection = null; $("#package-section").hidden = true; $("#explorer-section").hidden = true; $("#steps-section").hidden = true;
      showBuilderError(humanError(error)); setUploadPhase(null);
    }
  }

  /* ───────────── package root (выбирается прямо в проводнике) ───────────── */

  async function preparePackageRoot(manifestRoot = null) {
    const candidates = getPackageRootCandidates(state.inspection);
    state.packageRoot = candidates.includes(manifestRoot) ? manifestRoot : candidates.includes(state.packageRoot) ? state.packageRoot : ".";
    expandPath(state.packageRoot);
    await loadManifestForRoot();
    renderRootBar(); renderExplorer(); renderSteps(); updateManifestPreview();
  }
  async function setPackageRoot(root) {
    if (root === state.packageRoot) return;
    state.packageRoot = root;
    expandPath(root);
    await loadManifestForRoot();
    renderRootBar(); renderExplorer(); renderSteps(); updateManifestPreview();
  }
  function renderRootBar() {
    let bar = $("#root-bar");
    if (!bar) { // если старый HTML не менялся — подменяем старый список корней на панель
      bar = make("div", "root-bar"); bar.id = "root-bar";
      const old = $("#root-picker");
      if (old) old.replaceWith(bar); else $("#package-section")?.append(bar);
    }
    const hint = $("#package-root-hint") || $("#package-section .section-heading p");
    if (hint) { hint.removeAttribute("data-i18n"); hint.textContent = lt("rootHint"); }
    bar.replaceChildren();
    const label = make("span", "root-bar-label", lt("rootLabel"));
    const value = make("code", "root-bar-value", state.packageRoot === "." ? lt("archiveRoot") : state.packageRoot);
    const reset = make("button", "button button-quiet button-small", lt("resetRoot"));
    reset.type = "button"; reset.disabled = state.packageRoot === ".";
    reset.addEventListener("click", () => setPackageRoot("."));
    bar.append(label, value, reset);
  }

  async function loadManifestForRoot() {
    const manifestPath = getManifestPath(state.packageRoot); const text = await readZipText(state.inspection, manifestPath); const notice = $("#manifest-notice");
    if (!text) {
      notice.hidden = true;
      // Шаги, которые оказались вне нового корня, убираем, иначе манифест станет невалидным
      const kept = state.steps.filter((step) => pathIsInside(step.source, state.packageRoot));
      state.steps.filter((step) => !kept.includes(step)).forEach((step) => state.assignments.delete(step.source));
      state.steps = kept;
      return;
    }
    try {
      const raw = JSON.parse(text); const migrated = migrateManifestToV2(raw, getInfo(), state.packageRoot);
      state.manifestExtras = Object.fromEntries(Object.entries(raw).filter(([key]) => !["schemaVersion", "resource", "plugin", "package", "steps", "cleanup"].includes(key)));
      state.steps = (migrated.steps || []).map((step) => ({ ...step, source: step.source === "." ? state.packageRoot : state.packageRoot === "." ? step.source : `${state.packageRoot}/${step.source}` }));
      state.assignments = new Map(state.steps.map((step) => [step.source, { state: "install" }]));
      notice.hidden = false; $("#manifest-notice-text").textContent = raw.schemaVersion === 1 ? t("builder.manifestV1") : t("builder.manifestV2");
    } catch (error) {
      notice.hidden = false; $("#manifest-notice-text").textContent = "manifest.json could not be parsed; the visual configuration starts empty.";
      state.steps = []; state.assignments = new Map();
    }
  }

  /* ───────────── explorer ───────────── */

  function treeModel() {
    const root = { name: "", path: ".", directory: true, children: [] }; const map = new Map([[".", root]]);
    for (const entry of state.inspection?.entries || []) {
      const parts = entry.filename.split("/"); let parent = root; let path = "";
      parts.forEach((part, index) => {
        path = path ? `${path}/${part}` : part; let node = map.get(path);
        if (!node) { node = { name: part, path, directory: index < parts.length - 1 || entry.directory, children: [] }; map.set(path, node); parent.children.push(node); }
        parent = node;
      });
    }
    const sort = (node) => { node.children.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, undefined, { numeric: true })); node.children.forEach(sort); };
    sort(root); return root;
  }
  function assignmentFor(path) {
    let current = path;
    while (current) {
      const assignment = state.assignments.get(current);
      if (assignment) return { ...assignment, inherited: current !== path };
      const index = current.lastIndexOf("/"); current = index < 0 ? "" : current.slice(0, index);
    }
    return { state: "archive", inherited: false };
  }

  function renderExplorer() {
    const container = $("#package-explorer"); container.replaceChildren();
    const query = $("#tree-search").value.trim().toLowerCase(); const root = treeModel();
    const nameMatches = (node) => node.name.toLowerCase().includes(query);
    const descendantMatches = (node) => node.children.some((child) => nameMatches(child) || descendantMatches(child));

    const renderNode = (node, parent, ancestorMatched) => {
      const selfMatch = nameMatches(node);
      if (query && !ancestorMatched && !selfMatch && !descendantMatches(node)) return;

      const row = make("div", "tree-row"); row.dataset.path = node.path; row.dataset.directory = String(node.directory);
      row.setAttribute("role", "treeitem"); row.tabIndex = 0;

      const open = node.directory && (state.expanded.has(node.path) || Boolean(query));
      const toggle = make("button", "tree-toggle", node.directory ? (open ? "⌄" : "›") : ""); toggle.type = "button";
      toggle.setAttribute("aria-label", node.directory ? "Expand or collapse" : "");
      toggle.addEventListener("click", (event) => { event.stopPropagation(); if (state.expanded.has(node.path)) state.expanded.delete(node.path); else state.expanded.add(node.path); renderExplorer(); });

      const icon = make("span", `tree-icon ${node.directory ? "folder-icon" : isInstallerFile(node.path) ? "installer-icon" : "file-icon"}`, node.directory ? "▰" : isInstallerFile(node.path) ? "⚙" : "•");
      const name = make("span", "tree-name", node.name);

      const isRoot = node.directory && node.path === state.packageRoot;
      if (isRoot) name.append(make("em", "root-badge", lt("rootBadge")));
      const isAncestorOfRoot = node.directory && state.packageRoot.startsWith(`${node.path}/`);
      row.classList.toggle("is-root", isRoot);
      row.classList.toggle("is-outside-root", !pathIsInside(node.path, state.packageRoot) && !isAncestorOfRoot);

      const assignment = assignmentFor(node.path);
      const badge = make("span", `state-badge state-${assignment.state}${assignment.inherited ? " is-inherited" : ""}`, t(`builder.state${assignment.state === "install" ? "Install" : assignment.state === "exclude" ? "Exclude" : "Archive"}`));

      const menuButton = make("button", "tree-menu-button", "⋯"); menuButton.type = "button"; menuButton.setAttribute("aria-label", t("context.open"));
      menuButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const rect = menuButton.getBoundingClientRect();
        openContextMenu(node.path, node.directory, event.clientX || rect.left, event.clientY || rect.bottom);
      });

      row.append(toggle, icon, name, badge, menuButton);
      row.addEventListener("contextmenu", (event) => { event.preventDefault(); openContextMenu(node.path, node.directory, event.clientX, event.clientY); });
      row.addEventListener("keydown", (event) => {
        if (event.target !== row) return;
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); const rect = row.getBoundingClientRect(); openContextMenu(node.path, node.directory, rect.right - 220, rect.bottom); }
      });
      parent.append(row);

      if (open) {
        const children = make("div", "tree-children");
        node.children.forEach((child) => renderNode(child, children, ancestorMatched || (Boolean(query) && selfMatch)));
        parent.append(children);
      }
    };

    root.children.forEach((node) => renderNode(node, container, false));
    $("#explorer-empty").hidden = Boolean(container.children.length);
  }

  /* ───────────── context menu (живёт ВНУТРИ builder-dialog) ───────────── */

  // Модальный <dialog> делает всё вне себя неинтерактивным, поэтому меню переносим внутрь диалога.
  function mountContextMenu() {
    const menu = $("#context-menu"); const dialog = $("#builder-dialog");
    if (!menu || !dialog) return null;
    menu.removeAttribute("popover");
    if (menu.parentElement !== dialog) dialog.append(menu);
    return menu;
  }
  function openInstallAction(path, directory) {
    if (directory) return openOperation(path, "folder");
    if (/\.reg$/i.test(path)) return openOperation(path, "registry");
    if (/\.(exe|msi)$/i.test(path)) return openOperation(path, "installer");
    return openOperation(path, "copy");
  }
  function openContextMenu(path, directory, x, y) {
    const menu = mountContextMenu(); if (!menu) return;
    menu.replaceChildren();
    const inside = pathIsInside(path, state.packageRoot);
    const add = (label, action, disabled = false) => {
      const button = make("button", "context-menu-item", label);
      button.type = "button"; button.setAttribute("role", "menuitem"); button.disabled = disabled;
      button.addEventListener("click", () => { closeContextMenu(); action(); });
      menu.append(button);
    };

    if (directory) add(lt("setRoot"), () => setPackageRoot(path), path === state.packageRoot);
    add(t("context.install"), () => openInstallAction(path, directory), !inside);
    if (directory) {
      add(t("context.copyFolder"), () => openOperation(path, "folder"), !inside);
      add(t("context.copyContents"), () => openOperation(path, "contents"), !inside);
    } else {
      if (/\.(exe|msi)$/i.test(path)) add(t("context.markInstaller"), () => openOperation(path, "installer"), !inside);
      if (/\.reg$/i.test(path)) add(t("context.markRegistry"), () => openOperation(path, "registry"), !inside);
    }
    add(t("context.keep"), () => setArchiveState(path));
    add(t("context.exclude"), () => setExcludeState(path));
    if (state.assignments.has(path)) add(t("context.restore"), () => restoreState(path));

    menu.hidden = false;
    // The menu lives inside the modal so it stays above the dialog backdrop. Its coordinates
    // therefore need to be relative to the dialog, not the browser viewport.
    const dialog = $("#builder-dialog");
    const dialogRect = dialog.getBoundingClientRect();
    Object.assign(menu.style, { position: "absolute", inset: "auto", margin: "0", zIndex: "1000", left: "0px", top: "0px" });
    const size = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x - dialogRect.left, dialogRect.width - size.width - 8));
    const top = Math.max(8, Math.min(y - dialogRect.top, dialogRect.height - size.height - 8));
    menu.style.left = `${left}px`; menu.style.top = `${top}px`;

    contextMenuOpen = true;
    menu.querySelector("button:not(:disabled)")?.focus();
  }
  function closeContextMenu() {
    const menu = $("#context-menu"); if (!menu) return;
    menu.hidden = true; contextMenuOpen = false;
  }
  function onMenuKeydown(event) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from($("#context-menu").querySelectorAll("button:not(:disabled)")); if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    items[next].focus();
  }

  function removeStepsForSource(path) { state.steps = state.steps.filter((step) => step.source !== path); }
  function setArchiveState(path) { state.assignments.set(path, { state: "archive" }); removeStepsForSource(path); renderExplorer(); renderSteps(); updateManifestPreview(); }
  function setExcludeState(path) { state.assignments.set(path, { state: "exclude" }); removeStepsForSource(path); renderExplorer(); renderSteps(); updateManifestPreview(); }
  function restoreState(path) { state.assignments.delete(path); removeStepsForSource(path); renderExplorer(); renderSteps(); updateManifestPreview(); }

  /* ───────────── steps ───────────── */

  function renderSteps() {
    const list = $("#steps-list"); list.replaceChildren(); $("#steps-empty").hidden = state.steps.length > 0;
    state.steps.forEach((step, index) => {
      const row = make("li", "step-row"); const number = make("span", "step-number", String(index + 1).padStart(2, "0")); const detail = make("div", "step-detail");
      const typeLabel = step.type === "copy" ? `${t("operation.destination")}: ${destinationName(step.destination)}` : step.type === "installer" ? `${t("operation.markInstaller")} (${step.installerType.toUpperCase()})` : t("operation.markRegistry");
      detail.append(make("strong", null, typeLabel), make("small", null, step.source));
      const controls = make("div", "step-controls"); const up = make("button", "icon-button", "↑"); const down = make("button", "icon-button", "↓"); const remove = make("button", "icon-button", "×");
      [up, down, remove].forEach((button) => { button.type = "button"; });
      up.disabled = index === 0; down.disabled = index === state.steps.length - 1; up.title = "Move step up"; down.title = "Move step down";
      up.addEventListener("click", () => moveStep(index, -1)); down.addEventListener("click", () => moveStep(index, 1));
      remove.addEventListener("click", () => { state.steps.splice(index, 1); state.assignments.delete(step.source); renderExplorer(); renderSteps(); updateManifestPreview(); });
      controls.append(up, down, remove); row.append(number, detail, controls); list.append(row);
    });
  }
  function moveStep(index, offset) { const target = index + offset; if (target < 0 || target >= state.steps.length) return; [state.steps[index], state.steps[target]] = [state.steps[target], state.steps[index]]; renderSteps(); updateManifestPreview(); }

  /* ───────────── operation dialog ───────────── */

  function openOperation(path, kind) {
    state.operation = { path, kind };
    const directory = state.inspection.entries.find((entry) => entry.filename === path)?.directory;
    $("#operation-source").textContent = path; $("#operation-dialog").showModal();
    $("#operation-title").textContent = kind === "installer" ? t("operation.markInstaller") : kind === "registry" ? t("operation.markRegistry") : directory ? t("operation.folderInstall") : t("operation.fileInstall");
    const copyFields = $("#copy-operation-fields"); const installerFields = $("#installer-operation-fields"); const isInstallStep = kind === "installer" || kind === "registry";
    copyFields.hidden = isInstallStep; installerFields.hidden = !isInstallStep;
    if (!isInstallStep) {
      const mode = $("#operation-mode"); mode.replaceChildren();
      (directory ? ["folder", "contents"] : ["file"]).forEach((value) => { const option = make("option", null, t(`operation.${value}`)); option.value = value; mode.append(option); });
      mode.value = kind === "folder" || kind === "contents" ? kind : "file";
      renderDestinationOptions(); $("#operation-subpath").value = "";
    } else $("#operation-instructions").value = "";
  }
  function renderDestinationOptions() {
    const select = $("#operation-destination"); select.replaceChildren();
    DESTINATION_IDS.forEach((id) => { const option = make("option", null, destinationName(id)); option.value = id; select.append(option); });
    $("#operation-destination-help").textContent = DESTINATIONS[select.value]; updateOperationPreview();
  }
  function updateOperationPreview() {
    const operation = state.operation; if (!operation || $("#copy-operation-fields").hidden) return;
    const path = operation.path; const mode = $("#operation-mode").value; const target = $("#operation-subpath").value.trim(); const destination = destinationName($("#operation-destination").value);
    const item = mode === "folder" ? path.split("/").pop() : mode === "contents" ? "contents" : path.split("/").pop();
    $("#operation-preview").textContent = `${destination}${target ? `/${target.replace(/\\/g, "/")}` : ""}/${item}`;
    $("#operation-destination-help").textContent = DESTINATIONS[$("#operation-destination").value];
  }
  function closeOperation() { const dialog = $("#operation-dialog"); if (dialog.open) dialog.close(); state.operation = null; }
  function applyOperation(event) {
    event.preventDefault(); const operation = state.operation; if (!operation) return; const path = operation.path;
    if (!pathIsInside(path, state.packageRoot)) { showBuilderError(t("form.installOutsideRoot")); closeOperation(); return; }
    if (operation.kind === "installer" || operation.kind === "registry") {
      removeStepsForSource(path);
      state.steps.push(operation.kind === "registry"
        ? { type: "registry", source: path, instructions: $("#operation-instructions").value.trim() }
        : { type: "installer", source: path, installerType: installerTypeForPath(path), instructions: $("#operation-instructions").value.trim() });
      state.assignments.set(path, { state: "install" });
    } else {
      const targetSubPath = $("#operation-subpath").value.trim(); let safeSubPath = "";
      try { safeSubPath = targetSubPath ? normalizeRelativePath(targetSubPath) : ""; } catch (error) { showBuilderError(t("form.invalidDestination")); return; }
      removeStepsForSource(path);
      state.steps.push({ type: "copy", source: path, destination: $("#operation-destination").value, mode: $("#operation-mode").value, targetSubPath: safeSubPath });
      state.assignments.set(path, { state: "install" });
    }
    closeOperation(); renderExplorer(); renderSteps(); updateManifestPreview();
  }

  /* ───────────── manifest ───────────── */

  function joinRelative(left, right) { return [left, right].filter(Boolean).join("/"); }
  function getManifestSteps() {
    const result = [];
    for (const step of state.steps) {
      const overrides = step.type === "copy" && step.mode !== "file" && [...state.assignments.keys()].some((path) => path !== step.source && pathIsInside(path, step.source) && state.assignments.get(path)?.state !== "install");
      if (!overrides) { result.push(step); continue; }
      const explicitStepSources = new Set(state.steps.filter((candidate) => candidate !== step).map((candidate) => candidate.source));
      const sourceFiles = (state.inspection?.entries || []).filter((entry) => !entry.directory && pathIsInside(entry.filename, step.source));
      for (const entry of sourceFiles) {
        if ([...explicitStepSources].some((source) => pathIsInside(entry.filename, source)) || assignmentFor(entry.filename).state !== "install") continue;
        const relative = entry.filename === step.source ? "" : entry.filename.slice(step.source.length + 1);
        const relativeDirectory = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : "";
        const folderPrefix = step.mode === "folder" ? step.source.split("/").pop() : "";
        result.push({ type: "copy", source: entry.filename, destination: step.destination, mode: "file", targetSubPath: joinRelative(step.targetSubPath || "", joinRelative(folderPrefix, relativeDirectory)) });
      }
    }
    return result;
  }
  function getManifest() { return createManifest({ resource: getInfo(), packageRoot: state.packageRoot, steps: getManifestSteps(), extras: state.manifestExtras }); }
  function updateManifestPreview() {
    if (!state.inspection) { $("#manifest-preview").textContent = "{}"; return; }
    try { $("#manifest-preview").textContent = JSON.stringify(getManifest(), null, 2); } catch (error) { $("#manifest-preview").textContent = JSON.stringify({ error: error.message }, null, 2); }
  }
  function showBuilderError(message) { const node = $("#form-error"); node.hidden = false; node.textContent = message; }
  function validateBuilder() {
    if (state.migrationPending) return t("migration.confirm");
    const info = getInfo();
    if (!info.name || !isValidId(info.id)) return t("form.required");
    if (!RESOURCE_TYPES.includes(info.type)) return t("form.type");
    if (!validImage(info.imageUrl)) return t("form.imageInvalid");
    if (state.mode === "create" && state.catalog.plugins.some((resource) => resource.id === info.id)) return t("form.duplicateId");
    if (!state.inspection) return t("form.noSource");
    if (!state.packageRoot) return t("form.noRoot");
    try { getManifest(); } catch (error) { return error.message.includes("outside") ? t("form.installOutsideRoot") : t("form.invalidStep"); }
    return null;
  }

  /* ───────────── upload manager ───────────── */

  function setUploadPhase(phase, details = {}) {
    if (!phase) { if (state.upload && !["building", "manifest", "huggingFace", "github"].includes(state.upload.phase)) { state.upload = null; renderUploadManager(); } return; }
    if (!state.upload) state.upload = { resource: details.resource || "Resource", source: details.source || "—", phase };
    state.upload.phase = phase; if (details.resource) state.upload.resource = details.resource; if (details.source) state.upload.source = details.source;
    renderUploadManager();
  }
  function renderUploadManager() {
    const panel = $("#upload-manager"); if (!state.upload) { panel.hidden = true; return; } panel.hidden = false;
    $("#upload-title").textContent = state.upload.phase === "complete" ? t("upload.complete") : state.upload.phase === "failed" ? t("upload.failed") : state.upload.resource;
    $("#upload-resource").textContent = state.upload.resource || "—"; $("#upload-source").textContent = state.upload.source || "—";
    $("#upload-phase").textContent = t(`upload.${state.upload.phase}`) || state.upload.phase;
    const bar = $("#upload-progress-bar");
    if (Number.isFinite(state.upload.progress)) { bar.classList.remove("is-indeterminate"); bar.style.width = `${Math.max(0, Math.min(1, state.upload.progress)) * 100}%`; } else { bar.classList.add("is-indeterminate"); bar.style.width = "35%"; }
    $("#upload-progress-label").textContent = state.upload.progressLabel || t("upload.indeterminate");
    $("#upload-speed").textContent = state.upload.speed ? replaceTokens(t("upload.speed"), { speed: formatBytes(state.upload.speed) }) : "";
    $("#upload-hf-status").textContent = state.upload.hfStatus || "—"; $("#upload-github-status").textContent = state.upload.githubStatus || "—";
    $("#retry-catalog-sync").hidden = !state.pendingCatalogSync;
  }
  function updateUploadProgress(event, stage) {
    if (!state.upload) return;
    const numeric = typeof event === "number" ? event : Number(event?.progress ?? event?.ratio);
    const loaded = Number(event?.loaded ?? event?.uploaded ?? event?.bytesUploaded); const total = Number(event?.total ?? event?.totalBytes);
    if (Number.isFinite(numeric)) state.upload.progress = numeric > 1 ? numeric / 100 : numeric;
    else if (Number.isFinite(loaded) && Number.isFinite(total) && total > 0) state.upload.progress = loaded / total;
    if (Number.isFinite(loaded) && Number.isFinite(total)) state.upload.progressLabel = replaceTokens(t("upload.bytes"), { loaded: formatBytes(loaded), total: formatBytes(total) });
    if (Number.isFinite(loaded)) {
      const now = performance.now();
      if (state.upload.lastLoaded !== undefined && now > state.upload.lastTime) state.upload.speed = (loaded - state.upload.lastLoaded) / ((now - state.upload.lastTime) / 1000);
      state.upload.lastLoaded = loaded; state.upload.lastTime = now;
    }
    if (stage === "hf") state.upload.hfStatus = event?.status || "Uploading";
    renderUploadManager();
  }
  function notifyComplete(message) { showAlert(message); if ("Notification" in window && Notification.permission === "granted") new Notification("AE Manager", { body: message }); }

  /* ───────────── publish ───────────── */

  function buildRelease(resource, releaseId, zip, createdAt, updatedAt, archivePath) {
    return { releaseId, sizeBytes: zip.size, archivePath, downloadUrl: `https://huggingface.co/datasets/${API_CONFIG.HF_REPO_NAME}/resolve/main/${archivePath}`, manifestFile: "manifest.json", createdAt, updatedAt };
  }
  function mergeRelease(catalog, resourceInfo, release, mode, currentResource) {
    const next = { ...catalog, plugins: catalog.plugins.map((resource) => ({ ...resource, releases: [...(resource.releases || [])] })) };
    const index = next.plugins.findIndex((resource) => resource.id === resourceInfo.id);
    if (mode === "create" || mode === "new-release") {
      if (index < 0) next.plugins.push({ ...resourceInfo, createdAt: release.createdAt, updatedAt: release.updatedAt, latestReleaseId: release.releaseId, releases: [release] });
      else { const resource = next.plugins[index]; resource.releases.push(release); resource.latestReleaseId = release.releaseId; resource.updatedAt = release.updatedAt; }
    } else if (index >= 0) {
      const resource = next.plugins[index];
      resource.name = resourceInfo.name; resource.type = resourceInfo.type; resource.description = resourceInfo.description; resource.imageUrl = resourceInfo.imageUrl; resource.updatedAt = release.updatedAt;
      resource.releases = resource.releases.map((item) => item.releaseId === release.releaseId ? release : item); next.plugins[index] = resource;
    } else throw new Error(t("form.duplicateId"));
    return next;
  }
  async function saveCatalogReliable(next, message, reconcile) {
    try {
      const result = await saveCatalog(state.githubToken, next, state.catalogSha, message);
      state.catalog = result.catalog; state.catalogSha = result.sha; renderDashboard(); return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && reconcile) {
        const latest = await loadCatalog(state.githubToken); const merged = reconcile(latest.catalog);
        const result = await saveCatalog(state.githubToken, merged, latest.sha, message);
        state.catalog = result.catalog; state.catalogSha = result.sha; renderDashboard(); return result;
      }
      throw error;
    }
  }

  async function publish() {
    if (state.busy) return;
    const error = validateBuilder(); if (error) { showBuilderError(error); return; }
    state.busy = true; setBusy($("#publish-button"), true);
    const info = getInfo(); const now = new Date().toISOString();
    const existing = state.currentResource || state.catalog.plugins.find((resource) => resource.id === info.id);
    const releaseId = state.mode === "edit" ? state.currentRelease.releaseId : allocateReleaseId(existing);
    const archivePath = state.mode === "edit" ? state.currentRelease.archivePath : `plugins/${info.id}/${releaseId}.zip`;
    state.upload = { resource: info.name, source: state.inspection.sourceName, phase: "building", progress: 0, hfStatus: "—", githubStatus: "Waiting" }; renderUploadManager();
    try {
      const manifest = getManifest();
      // buildArchive закрывает inspection в finally — отдаём ему обёртку с «пустым» close(),
      // чтобы после отмены подтверждения или ошибки загрузки можно было опубликовать снова без перевыбора файла.
      const buildInspection = { ...state.inspection, close: async () => undefined };
      const finalZip = await buildArchive(buildInspection, manifest, { packageRoot: state.packageRoot, shouldInclude: (entry) => assignmentFor(entry.filename).state !== "exclude" }, (progress) => {
        state.upload.phase = progress.stage === "manifest" ? "manifest" : "building";
        state.upload.progress = progress.total ? progress.current / progress.total : undefined;
        state.upload.progressLabel = progress.total ? `${progress.current} / ${progress.total}` : "";
        if (progress.bytesProcessed !== undefined) state.upload.progressLabel = `${formatBytes(progress.bytesProcessed)} / ${formatBytes(progress.totalBytes)}`;
        renderUploadManager();
      });
      if (state.mode === "edit") {
        const confirmed = await confirmAction(replaceTokens(t("form.editConfirm"), { path: archivePath }));
        if (!confirmed) { state.upload = null; renderUploadManager(); return; }
      } else {
        const remotePaths = await listArchivePaths(state.hfToken);
        if (remotePaths.includes(archivePath) && !(await confirmAction(replaceTokens(t("form.archiveExists"), { path: archivePath })))) { state.upload = null; renderUploadManager(); return; }
      }
      state.upload.phase = "huggingFace"; state.upload.hfStatus = "Uploading"; state.upload.progress = undefined; renderUploadManager();
      // The upload manager is intentionally independent from the builder. Close the editor
      // before the network upload so the dashboard remains usable while Hugging Face works.
      closeBuilder();
      await uploadArchive(state.hfToken, archivePath, finalZip, `${state.mode === "edit" ? "Replace" : "Publish"} ${info.name} ${releaseId}`, (event) => updateUploadProgress(event, "hf"));
      state.upload.hfStatus = "Complete";
      const release = buildRelease(info, releaseId, finalZip, state.mode === "edit" ? state.currentRelease.createdAt : now, now, archivePath);
      const next = mergeRelease(state.catalog, info, release, state.mode, state.currentResource);
      state.upload.phase = "github"; state.upload.githubStatus = "Updating"; state.upload.progress = undefined; renderUploadManager();
      try {
        await saveCatalogReliable(next, `${state.mode === "edit" ? "Replace" : "Publish"} ${info.name} ${releaseId}`, (latest) => mergeRelease(latest, info, release, state.mode, state.currentResource));
        state.upload.githubStatus = "Complete"; state.upload.phase = "complete"; state.upload.progress = 1; state.upload.progressLabel = ""; renderUploadManager();
        closeBuilder(); notifyComplete(t("dashboard.pluginPublished"));
      } catch (catalogError) {
        state.pendingCatalogSync = { catalog: next, info, release, mode: state.mode, resource: state.currentResource };
        state.upload.phase = "complete"; state.upload.githubStatus = "Failed"; renderUploadManager();
        showAlert(t("dashboard.archiveUploadedCatalogFailed"), "error", { label: t("dashboard.retryCatalog"), handler: retryCatalogSync });
      }
    } catch (publishError) {
      state.upload.phase = "failed"; state.upload.error = humanError(publishError); renderUploadManager(); showAlert(humanError(publishError), "error");
    } finally { state.busy = false; setBusy($("#publish-button"), false); }
  }
  async function retryCatalogSync() {
    const pending = state.pendingCatalogSync; if (!pending) return;
    try {
      state.upload = { ...(state.upload || {}), resource: pending.info.name, source: pending.release.archivePath, phase: "github", githubStatus: "Retrying", hfStatus: "Complete" }; renderUploadManager();
      const latest = await loadCatalog(state.githubToken); const merged = mergeRelease(latest.catalog, pending.info, pending.release, pending.mode, pending.resource);
      const result = await saveCatalog(state.githubToken, merged, latest.sha, `Sync ${pending.info.name} ${pending.release.releaseId}`);
      state.catalog = result.catalog; state.catalogSha = result.sha; state.pendingCatalogSync = null;
      state.upload.phase = "complete"; state.upload.githubStatus = "Complete"; renderUploadManager(); renderDashboard(); showAlert(t("dashboard.catalogSynced"));
    } catch (error) {
      state.upload.githubStatus = "Failed"; renderUploadManager(); showAlert(humanError(error), "error", { label: t("dashboard.retryCatalog"), handler: retryCatalogSync });
    }
  }

  /* ───────────── open / edit / close builder ───────────── */

  async function loadReleaseForEdit(resource, release) {
    resetBuilder(); state.mode = "edit"; state.currentResource = resource; state.currentRelease = release;
    $("#builder-title").textContent = t("builder.editTitle"); $("#publish-button-label").textContent = t("builder.save");
    $("#resource-name").value = resource.name; $("#resource-type").value = resource.type; $("#resource-description").value = resource.description || ""; $("#resource-image-url").value = resource.imageUrl || "";
    setImagePreview(resource.imageUrl || ""); $("#builder-dialog").showModal(); mountContextMenu();
    setUploadPhase("reading", { resource: resource.name, source: release.archivePath });
    try {
      const blob = await downloadArchive(state.hfToken, release.archivePath);
      const file = new File([blob], `${resource.id}-${release.releaseId}.zip`, { type: "application/zip" });
      state.inspection = await inspectZip(file); state.expanded = topLevelExpanded();
      $("#source-summary").hidden = false; $("#source-name").textContent = file.name; $("#source-size").textContent = formatBytes(file.size);
      $("#source-entry-count").textContent = `${state.inspection.entries.filter((entry) => !entry.directory).length} files`;
      $("#package-section").hidden = false; $("#explorer-section").hidden = false; $("#steps-section").hidden = false;
      let oldManifest = null; let root = ".";
      const rootText = await readZipText(state.inspection, "manifest.json");
      if (rootText) { try { oldManifest = JSON.parse(rootText); } catch (error) { /* ignore */ } }
      if (oldManifest) root = oldManifest?.package?.root || oldManifest?.package?.rootPath || ".";
      else {
        for (const candidate of getPackageRootCandidates(state.inspection).filter((candidate) => candidate !== ".")) {
          const nestedText = await readZipText(state.inspection, getManifestPath(candidate)); if (!nestedText) continue;
          try { oldManifest = JSON.parse(nestedText); root = candidate; break; } catch (error) { /* ignore */ }
        }
      }
      await preparePackageRoot(root); setUploadPhase(null);
    } catch (error) { setUploadPhase("failed", { resource: resource.name, source: release.archivePath }); showBuilderError(humanError(error)); }
  }
  function openBuilder(mode = "create", resource = null) {
    if (mode === "edit" && resource) { loadReleaseForEdit(resource, latestRelease(resource)); return; }
    resetBuilder(); state.mode = mode; state.currentResource = resource;
    if (resource) {
      $("#resource-name").value = resource.name; $("#resource-type").value = resource.type; $("#resource-description").value = resource.description || ""; $("#resource-image-url").value = resource.imageUrl || ""; setImagePreview(resource.imageUrl || "");
    }
    $("#builder-title").textContent = t("builder.addTitle"); $("#publish-button-label").textContent = t("builder.publish");
    $("#builder-dialog").showModal(); mountContextMenu();
  }
  function closeBuilder() {
    closeContextMenu();
    const dialog = $("#builder-dialog"); if (dialog.open) dialog.close();
    state.inspection?.close?.(); state.inspection = null;
  }

  async function handleCatalogAction(event) {
    const button = event.target.closest("[data-action]"); if (!button) return;
    if (state.migrationPending) { showMigration(); return; }
    const resource = state.catalog?.plugins?.find((candidate) => candidate.id === button.dataset.resourceId); if (!resource) return;
    if (button.dataset.action === "edit") await loadReleaseForEdit(resource, resource.releases.find((release) => release.releaseId === button.dataset.releaseId) || latestRelease(resource));
    if (button.dataset.action === "new-release") openBuilder("new-release", resource);
    if (button.dataset.action === "remove") {
      if (!(await confirmAction(`Remove ${resource.name} from the catalog? Existing archives will remain in Hugging Face.`))) return;
      try {
        const next = { ...state.catalog, plugins: state.catalog.plugins.filter((item) => item.id !== resource.id) };
        await saveCatalogReliable(next, `Remove ${resource.name}`, (latest) => ({ ...latest, plugins: latest.plugins.filter((item) => item.id !== resource.id) }));
        showAlert(t("dashboard.pluginRemoved"));
      } catch (error) { showAlert(humanError(error), "error"); }
    }
  }

  /* ───────────── events / init ───────────── */

  function bindEvents() {
    mountContextMenu();
    $("#admin-form").addEventListener("submit", (event) => { event.preventDefault(); connect(); });
    $("#disconnect-button").addEventListener("click", disconnect);
    $("#refresh-button").addEventListener("click", refreshCatalog);
    $("#catalog-search").addEventListener("input", renderCatalog);
    $("#type-filter").addEventListener("change", renderCatalog);
    $("#sort-filter").addEventListener("change", renderCatalog);
    $("#catalog-grid").addEventListener("click", handleCatalogAction);
    $("#add-resource-button").addEventListener("click", () => openBuilder());
    $("#empty-add-button").addEventListener("click", () => openBuilder());

    $("#resource-form").addEventListener("submit", (event) => { event.preventDefault(); publish(); });
    $$("[data-close-builder]").forEach((button) => button.addEventListener("click", closeBuilder));
    $("#builder-dialog").addEventListener("cancel", (event) => {
      event.preventDefault();
      // Esc сначала закрывает меню, а не весь билдер
      if (contextMenuOpen || Date.now() - lastEscapeClose < 200) return;
      closeBuilder();
    });
    $("#resource-name").addEventListener("input", updateManifestPreview);
    $("#resource-image-url").addEventListener("input", () => { setImagePreview($("#resource-image-url").value.trim()); updateManifestPreview(); });
    $("#resource-description").addEventListener("input", updateManifestPreview);
    $("#resource-type").addEventListener("change", updateManifestPreview);
    $$(".source-tab").forEach((button) => button.addEventListener("click", () => setSourceMode(button.dataset.sourceMode)));
    $("#source-zip").addEventListener("change", () => inspectSource($("#source-zip").files, $("#source-zip").files[0]?.name, true));
    $("#source-folder").addEventListener("change", () => inspectSource($("#source-folder").files, "Selected folder"));
    $("#source-files").addEventListener("change", () => inspectSource($("#source-files").files, "Selected files"));
    $("#tree-search").addEventListener("input", renderExplorer);
    $("#package-explorer").addEventListener("scroll", closeContextMenu);
    window.addEventListener("resize", closeContextMenu);

    $("#operation-form").addEventListener("submit", applyOperation);
    $$("[data-close-operation]").forEach((button) => button.addEventListener("click", closeOperation));
    $("#operation-dialog").addEventListener("cancel", (event) => { event.preventDefault(); closeOperation(); });
    $("#operation-destination").addEventListener("change", updateOperationPreview);
    $("#operation-mode").addEventListener("change", updateOperationPreview);
    $("#operation-subpath").addEventListener("input", updateOperationPreview);

    $("#upload-collapse").addEventListener("click", () => {
      const details = $("#upload-details"); const collapsed = details.hidden; details.hidden = !collapsed;
      $("#upload-collapse").textContent = collapsed ? "−" : "+"; $("#upload-collapse").setAttribute("aria-expanded", String(collapsed));
    });
    $("#retry-catalog-sync").addEventListener("click", retryCatalogSync);
    $("#migration-confirm").addEventListener("click", confirmMigration);
    $("#migration-cancel").addEventListener("click", () => $("#migration-dialog").close());
    $("#clear-debug")?.addEventListener("click", () => $("#debug-log").replaceChildren());

    $("#context-menu").addEventListener("keydown", onMenuKeydown);
    document.addEventListener("click", (event) => { if (!event.target.closest("#context-menu")) closeContextMenu(); });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && contextMenuOpen) { event.preventDefault(); event.stopPropagation(); lastEscapeClose = Date.now(); closeContextMenu(); }
    }, true);
  }

  function init() {
    const query = new URLSearchParams(window.location.search);
    if (query.has("github-token") || query.has("hf-token")) {
      const clean = new URL(window.location.href); clean.searchParams.delete("github-token"); clean.searchParams.delete("hf-token");
      window.history.replaceState({}, document.title, `${clean.pathname}${clean.search}${clean.hash}`);
      $("#form-status").textContent = t("admin.urlTokensIgnored");
    }
    bindPasswordToggles(); bindEvents();
    window.AEManagerI18n.init({ onLanguageChange: () => { bindPasswordToggles(); renderDashboard(); renderRootBar(); renderExplorer(); renderSteps(); updateManifestPreview(); } });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true }); else init();
}());
