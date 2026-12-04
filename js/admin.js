import {
  API_CONFIG,
  ApiError,
  deleteArchive,
  downloadArchive,
  listArchivePaths,
  loadCatalog,
  saveCatalog,
  uploadArchive,
  verifyConnections
} from "./admin-api.js";
import { buildArchive, inspectZip, readZipText } from "./admin-zip.js";

(function () {
  "use strict";

  const debugLog = (message, details) => window.AEManagerDebug?.log(message, details);
  const debugError = (message, details) => window.AEManagerDebug?.error(message, details);
  debugLog("Admin module loaded");

  const TYPE_VALUES = ["plugin", "script", "preset", "cep-extension", "installer"];
  const TARGET_VALUES = ["AE_PLUGINS", "AE_SCRIPTS", "AE_SCRIPTS_STARTUP", "AE_PRESETS", "AE_CEP_EXTENSIONS", "CUSTOM"];
  const INSTALLER_TYPES = ["exe", "msi", "reg"];
  const RUN_AT_VALUES = ["BEFORE_COPY", "AFTER_COPY", "MANUAL"];
  const VIEW_STORAGE_KEY = "ae-manager-admin-view";
  const githubRepoLabel = `${API_CONFIG.GITHUB_REPO.owner}/${API_CONFIG.GITHUB_REPO.repo}`;

  const state = {
    githubToken: null,
    hfToken: null,
    catalog: null,
    catalogSha: null,
    view: getStoredView(),
    mode: null,
    currentPlugin: null,
    archiveInspection: null,
    aeVersions: [],
    mappings: [],
    installers: [],
    idManuallyEdited: false,
    pendingCatalogSync: null,
    busy: false
  };

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const t = (key) => window.AEManagerI18n.getText(key);
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function getStoredView() {
    try {
      return window.localStorage.getItem(VIEW_STORAGE_KEY) === "list" ? "list" : "cards";
    } catch (error) {
      return "cards";
    }
  }

  function setStoredView(view) {
    try { window.localStorage.setItem(VIEW_STORAGE_KEY, view); } catch (error) { /* Preference storage is optional. */ }
  }

  function formatBytes(size) {
    if (!Number.isFinite(Number(size)) || Number(size) < 0) return "—";
    const value = Number(size);
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value < 10485760 ? 1 : 0)} MB`;
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return new Intl.DateTimeFormat(document.documentElement.lang || "en", { dateStyle: "medium" }).format(date);
  }

  function toIso(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  function toDateTimeLocal(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const offset = date.getTimezoneOffset() * 60000;
    return new Date(date.getTime() - offset).toISOString().slice(0, 16);
  }

  function slugify(value) {
    return String(value || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
  }

  function isValidId(value) { return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value); }
  function isSafeRelativePath(value) { return Boolean(value) && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).some((part) => part === ".."); }
  function isValidImageUrl(value) {
    if (!value) return true;
    try { return new URL(value).protocol === "https:"; } catch (error) { return false; }
  }

  function compareVersions(left, right) {
    const parse = (value) => {
      const match = String(value || "").trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/);
      return match ? [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)] : null;
    };
    const a = parse(left);
    const b = parse(right);
    if (a && b) return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    return String(left || "").localeCompare(String(right || ""), undefined, { numeric: true, sensitivity: "base" });
  }

  function latestRelease(plugin) {
    if (!Array.isArray(plugin?.releases) || !plugin.releases.length) return null;
    const exact = plugin.releases.find((release) => release.version === plugin.latestVersion);
    return exact || [...plugin.releases].sort((a, b) => compareVersions(b.version, a.version))[0];
  }

  function allAeVersions(plugin) {
    return [...new Set((plugin.releases || []).flatMap((release) => Array.isArray(release.aeVersions) ? release.aeVersions : []))].sort(compareVersions);
  }

  function humanError(error) {
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) return error.service === "GitHub" ? t("form.githubPermission") : error.service === "Hugging Face" ? t("form.hfPermission") : t("form.networkError");
      if (error.code === "INVALID_CATALOG") return error.message;
      if (error.service) return `${error.service}: ${error.message}`;
    }
    return error?.message || t("form.networkError");
  }

  function showAlert(message, kind = "info", action) {
    const alert = $("#dashboard-alert");
    if (!alert) return;
    alert.hidden = false;
    alert.classList.toggle("is-error", kind === "error");
    alert.replaceChildren();
    alert.append(make("span", "alert-text", message));
    if (action) {
      const actionButton = make("button", "text-button", action.label);
      actionButton.type = "button";
      actionButton.addEventListener("click", action.handler, { once: true });
      alert.append(actionButton);
    }
  }

  function clearAlert() {
    const alert = $("#dashboard-alert");
    if (alert) { alert.hidden = true; alert.replaceChildren(); }
  }

  function setBusy(button, busy) {
    if (!button) return;
    button.disabled = busy;
    button.setAttribute("aria-busy", String(busy));
  }

  function updatePasswordToggle(toggle, input) {
    const visible = input.type === "text";
    const label = toggle.querySelector("[data-toggle-label]");
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.setAttribute("aria-label", t(visible ? "admin.tokenVisibilityShown" : "admin.tokenVisibilityHidden"));
    if (label) label.textContent = t(visible ? label.dataset.hideKey : label.dataset.showKey);
  }

  function bindPasswordToggles() {
    $$('[data-password-toggle]').forEach((toggle) => {
      const input = document.getElementById(toggle.dataset.passwordToggle);
      if (!input || toggle.dataset.bound) return;
      toggle.dataset.bound = "true";
      updatePasswordToggle(toggle, input);
      toggle.addEventListener("click", () => {
        input.type = input.type === "password" ? "text" : "password";
        updatePasswordToggle(toggle, input);
      });
    });
  }

  async function confirmAction(message, title = "Confirm action") {
    const dialog = $("#confirm-dialog");
    const titleNode = $("#confirm-title");
    const messageNode = $("#confirm-message");
    const accept = $("#confirm-accept");
    const cancel = $("#confirm-cancel");
    if (!dialog || !accept || !cancel) return false;
    titleNode.textContent = title;
    messageNode.textContent = message;
    return new Promise((resolve) => {
      const finish = (result) => {
        accept.removeEventListener("click", onAccept);
        cancel.removeEventListener("click", onCancel);
        dialog.removeEventListener("cancel", onCancel);
        if (dialog.open) dialog.close();
        resolve(result);
      };
      const onAccept = () => finish(true);
      const onCancel = () => finish(false);
      accept.addEventListener("click", onAccept);
      cancel.addEventListener("click", onCancel);
      dialog.addEventListener("cancel", onCancel);
      dialog.showModal();
    });
  }

  async function connect() {
    debugLog("Connect button handler started");
    const githubToken = $("#github-token")?.value.trim();
    const hfToken = $("#hf-token")?.value.trim();
    const button = $("#admin-form button[type=submit]");
    const status = $("#form-status");
    debugLog("Credentials read from form", { githubPresent: Boolean(githubToken), huggingFacePresent: Boolean(hfToken) });
    if (!githubToken || !hfToken) {
      if (status) status.textContent = t("form.enterBothTokens");
      debugLog("Connection stopped: both fields are required");
      return;
    }
    setBusy(button, true);
    if (status) status.textContent = t("form.verifying");
    try {
      debugLog("Connection verification requested");
      await verifyConnections(githubToken, hfToken);
      debugLog("Connection verification succeeded in admin module");
      state.githubToken = githubToken;
      state.hfToken = hfToken;
      debugLog("Dashboard reveal started");
      const loginView = $("#login-view");
      const dashboardView = $("#dashboard-view");
      loginView.hidden = true;
      loginView.setAttribute("hidden", "");
      dashboardView.hidden = false;
      dashboardView.removeAttribute("hidden");
      debugLog("Dashboard DOM state updated", {
        loginHidden: loginView.hidden,
        dashboardHidden: dashboardView.hidden,
        dashboardDisplay: getComputedStyle(dashboardView).display
      });
      await refreshCatalog();
      window.scrollTo(0, 0);
      debugLog("Dashboard refresh finished");
    } catch (error) {
      debugError("Connection handler failed", { name: error?.name, status: error?.status, service: error?.service, code: error?.code, message: error?.message });
      if (status) status.textContent = humanError(error);
    } finally {
      setBusy(button, false);
      debugLog("Connect button handler finished");
    }
  }

  function disconnect() {
    state.githubToken = null;
    state.hfToken = null;
    state.catalog = null;
    state.catalogSha = null;
    state.pendingCatalogSync = null;
    state.currentPlugin = null;
    $("#github-token").value = "";
    $("#hf-token").value = "";
    $("#login-view").hidden = false;
    $("#dashboard-view").hidden = true;
    clearAlert();
  }

  async function refreshCatalog() {
    debugLog("Dashboard catalog refresh started");
    const loading = $("#catalog-loading");
    if (loading) loading.hidden = false;
    clearAlert();
    try {
      const result = await loadCatalog(state.githubToken);
      state.catalog = result.catalog;
      state.catalogSha = result.sha;
      debugLog("Dashboard catalog refresh succeeded", { resourceCount: result.catalog.plugins.length, hasSha: Boolean(result.sha) });
      $("#add-plugin-button").disabled = false;
      $("#empty-add-button").disabled = false;
      renderDashboard();
    } catch (error) {
      debugError("Dashboard catalog refresh failed", { status: error?.status, code: error?.code, message: error?.message });
      showAlert(humanError(error), "error");
      state.catalog = null;
      $("#add-plugin-button").disabled = true;
      $("#empty-add-button").disabled = true;
      renderDashboard();
    } finally {
      if (loading) loading.hidden = true;
      debugLog("Dashboard catalog refresh finished");
    }
  }

  function renderStats() {
    if (!state.catalog) {
      $$('[data-stat]').forEach((node) => { node.textContent = "—"; });
      return;
    }
    const plugins = state.catalog?.plugins || [];
    $("[data-stat=resources]").textContent = String(plugins.length);
    TYPE_VALUES.forEach((type) => { const node = $(`[data-stat="${type}"]`); if (node) node.textContent = String(plugins.filter((plugin) => plugin.type === type).length); });
  }

  function updateAeFilter() {
    const select = $("#ae-filter");
    if (!select) return;
    const selected = select.value;
    const versions = [...new Set((state.catalog?.plugins || []).flatMap(allAeVersions))].sort(compareVersions);
    select.replaceChildren();
    const all = make("option", null, t("dashboard.filterAllVersions"));
    all.value = "all";
    select.append(all);
    versions.forEach((version) => { const option = make("option", null, version); option.value = version; select.append(option); });
    select.value = versions.includes(selected) ? selected : "all";
  }

  function getFilteredPlugins() {
    const query = $("#catalog-search")?.value.trim().toLowerCase() || "";
    const type = $("#type-filter")?.value || "all";
    const aeVersion = $("#ae-filter")?.value || "all";
    const sort = $("#sort-filter")?.value || "updated";
    const plugins = (state.catalog?.plugins || []).filter((plugin) => {
      const haystack = [plugin.id, plugin.name, plugin.description, ...(plugin.tags || [])].join(" ").toLowerCase();
      return (!query || haystack.includes(query)) && (type === "all" || plugin.type === type) && (aeVersion === "all" || allAeVersions(plugin).includes(aeVersion));
    });
    return plugins.sort((a, b) => {
      if (sort === "name") return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" });
      if (sort === "version") return compareVersions(latestRelease(b)?.version, latestRelease(a)?.version);
      if (sort === "size") return (latestRelease(b)?.sizeBytes || 0) - (latestRelease(a)?.sizeBytes || 0);
      const key = sort === "created" ? "createdAt" : "updatedAt";
      return new Date(b[key] || 0) - new Date(a[key] || 0);
    });
  }

  function createPluginImage(imageUrl, className) {
    const wrap = make("div", className || "plugin-image");
    const fallback = make("span", "plugin-image-fallback", "✦");
    wrap.append(fallback);
    if (imageUrl) {
      const image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.src = imageUrl;
      image.addEventListener("load", () => fallback.remove());
      image.addEventListener("error", () => image.remove());
      wrap.append(image);
    }
    return wrap;
  }

  function createTypeBadge(type) { return make("span", "type-badge", t(`types.${type}`) || type); }

  function createCompatibility(plugin) {
    const wrap = make("div", "compatibility-list");
    const versions = allAeVersions(plugin);
    if (!versions.length) { wrap.append(make("span", "compatibility-chip", t("actions.noCompatibility"))); return wrap; }
    versions.forEach((version) => wrap.append(make("span", "compatibility-chip", version)));
    return wrap;
  }

  function createPluginActions(plugin) {
    const actions = make("div", "plugin-actions");
    [["edit", "actions.edit"], ["add-version", "actions.addVersion"], ["remove-catalog", "actions.removeCatalog"]].forEach(([action, label]) => {
      const button = make("button", `action-button${action === "remove-catalog" ? " is-danger" : ""}`, t(label));
      button.type = "button";
      button.dataset.action = action;
      button.dataset.pluginId = plugin.id;
      actions.append(button);
    });
    return actions;
  }

  function createCard(plugin) {
    const release = latestRelease(plugin);
    const card = make("article", "plugin-card");
    card.append(createPluginImage(plugin.imageUrl));
    const body = make("div", "plugin-card-body");
    const titleRow = make("div", "plugin-card-title-row");
    titleRow.append(make("h3", null, plugin.name || plugin.id), createTypeBadge(plugin.type));
    body.append(titleRow);
    body.append(make("p", "plugin-description", plugin.description || "—"));
    const meta = make("div", "plugin-meta");
    [[t("form.version"), release?.version || "—"], [t("actions.archive"), formatBytes(release?.sizeBytes)], [t("actions.releases"), String(plugin.releases?.length || 0)]].forEach(([label, value]) => {
      const item = make("div", "meta-item"); item.append(make("small", null, label), make("span", null, value)); meta.append(item);
    });
    body.append(meta, createCompatibility(plugin));
    const dates = make("div", "plugin-date-row"); dates.append(make("span", null, `${t("actions.created")} ${formatDate(plugin.createdAt)}`), make("span", null, `${t("actions.updated")} ${formatDate(plugin.updatedAt)}`)); body.append(dates);
    body.append(createPluginActions(plugin));
    card.append(body);
    return card;
  }

  function createList(plugin) {
    const release = latestRelease(plugin);
    const row = make("div", "list-row");
    row.append(createPluginImage(plugin.imageUrl, "list-thumb"));
    row.append(make("div", "list-name", plugin.name || plugin.id));
    row.append(createTypeBadge(plugin.type));
    row.append(make("span", "list-meta", release?.version || "—"));
    row.append(make("span", "list-meta", formatBytes(release?.sizeBytes)));
    const ae = make("span", "list-meta", allAeVersions(plugin).join(", ") || t("actions.noCompatibility")); row.append(ae);
    row.append(make("span", "list-meta", formatDate(plugin.createdAt)));
    row.append(make("span", "list-meta", formatDate(plugin.updatedAt)));
    row.append(createPluginActions(plugin));
    return row;
  }

  function renderCatalog() {
    const grid = $("#catalog-grid");
    const list = $("#catalog-list");
    const empty = $("#empty-state");
    const plugins = state.catalog?.plugins || [];
    if (!state.catalog) {
      empty.hidden = true;
      grid.hidden = true;
      list.hidden = true;
      return;
    }
    const filtered = getFilteredPlugins();
    grid.replaceChildren();
    list.replaceChildren();
    const noResults = plugins.length > 0 && filtered.length === 0;
    empty.hidden = filtered.length > 0;
    empty.querySelector("h3").textContent = noResults ? t("dashboard.noResults") : t("dashboard.emptyTitle");
    empty.querySelector("p").textContent = noResults ? "" : t("dashboard.emptyDescription");
    $("#empty-add-button").hidden = noResults;
    filtered.forEach((plugin) => grid.append(createCard(plugin)));
    const header = make("div", "list-row list-header");
    ["", t("form.name"), t("form.type"), t("form.version"), t("actions.archive"), t("form.aeVersions"), t("actions.created"), t("actions.updated"), ""].forEach((label) => header.append(make("span", null, label)));
    list.append(header);
    filtered.forEach((plugin) => list.append(createList(plugin)));
    const listVisible = state.view === "list" && filtered.length > 0;
    grid.hidden = state.view === "list";
    list.hidden = !listVisible;
    if (state.view === "cards") grid.hidden = filtered.length === 0;
    $("#cards-view-button").classList.toggle("is-active", state.view === "cards");
    $("#list-view-button").classList.toggle("is-active", state.view === "list");
    $("#cards-view-button").setAttribute("aria-pressed", String(state.view === "cards"));
    $("#list-view-button").setAttribute("aria-pressed", String(state.view === "list"));
  }

  function renderDashboard() {
    renderStats();
    updateAeFilter();
    renderCatalog();
  }

  function setImagePreview(value) {
    const wrap = $("#image-preview-wrap");
    const image = $("#image-preview");
    const fallback = $("#image-preview-fallback");
    image.hidden = true;
    fallback.hidden = false;
    image.onload = () => { image.hidden = false; fallback.hidden = true; };
    image.onerror = () => { image.hidden = true; fallback.hidden = false; };
    if (isValidImageUrl(value) && value) image.src = value;
    else image.removeAttribute("src");
    wrap?.setAttribute("aria-label", value ? "Image preview" : "No image preview");
  }

  function resetForm() {
    $("#plugin-form").reset();
    $("#plugin-form").classList.remove("mode-version");
    $("#form-error").hidden = true;
    $("#form-error").textContent = "";
    $("#manual-timestamps").hidden = true;
    $("#existing-releases").hidden = true;
    $("#edit-timestamps").hidden = true;
    $("#release-form-section").classList.remove("metadata-only");
    $("#installation-form-section").hidden = false;
    $("#release-zip").value = "";
    $("#created-at").value = "";
    $("#updated-at").value = "";
    $("#ae-version-tags").replaceChildren();
    $("#mappings-list").replaceChildren();
    $("#installers-list").replaceChildren();
    $("#archive-tree").replaceChildren();
    $("#archive-inspector").hidden = true;
    $("#manifest-warning").hidden = true;
    $("#replace-manifest").checked = false;
    $("#manifest-preview").textContent = "{ }";
    $("#image-preview").hidden = true;
    $("#image-preview-fallback").hidden = false;
    state.currentPlugin = null;
    state.archiveInspection = null;
    state.aeVersions = [];
    state.mappings = [];
    state.installers = [];
    state.idManuallyEdited = false;
  }

  function setFormDisabled(disabled) {
    ["#plugin-name", "#plugin-id", "#plugin-type", "#plugin-description", "#plugin-image-url", "#plugin-tags"].forEach((selector) => { $(selector).disabled = disabled; });
  }

  function renderVersionTags() {
    const list = $("#ae-version-tags");
    list.replaceChildren();
    state.aeVersions.forEach((version) => {
      const tag = make("span", "editable-tag", version);
      const remove = make("button", null, "×"); remove.type = "button"; remove.setAttribute("aria-label", `Remove ${version}`); remove.addEventListener("click", () => { state.aeVersions = state.aeVersions.filter((value) => value !== version); renderVersionTags(); updateManifestPreview(); });
      tag.append(remove); list.append(tag);
    });
  }

  function archiveSourceOptions(select, includeEmpty = false, filesOnly = false) {
    select.replaceChildren();
    if (includeEmpty) { const option = make("option", null, t("form.source")); option.value = ""; select.append(option); }
    const entries = state.archiveInspection?.entries || [];
    entries.filter((entry) => !filesOnly || !entry.directory).forEach((entry) => { const option = make("option", null, entry.filename); option.value = entry.filename; select.append(option); });
  }

  function renderMappings() {
    const list = $("#mappings-list"); list.replaceChildren();
    if (!state.mappings.length) { list.append(make("div", "empty-subsection", t("form.noMappings"))); return; }
    state.mappings.forEach((mapping, index) => {
      const row = make("div", "mapping-row");
      const source = document.createElement("select"); source.setAttribute("aria-label", t("form.source")); archiveSourceOptions(source, true); source.value = mapping.source || ""; source.addEventListener("change", () => { mapping.source = source.value; updateManifestPreview(); });
      const target = document.createElement("select"); target.setAttribute("aria-label", t("form.destination")); TARGET_VALUES.forEach((value) => { const option = make("option", null, value); option.value = value; target.append(option); }); target.value = mapping.target; target.addEventListener("change", () => { mapping.target = target.value; updateManifestPreview(); });
      const subPath = document.createElement("input"); subPath.placeholder = t("form.subPath"); subPath.value = mapping.subPath || ""; subPath.setAttribute("aria-label", t("form.subPath")); subPath.addEventListener("input", () => { mapping.subPath = subPath.value; updateManifestPreview(); });
      const remove = make("button", "remove-row", "×"); remove.type = "button"; remove.setAttribute("aria-label", "Remove mapping"); remove.addEventListener("click", () => { state.mappings.splice(index, 1); renderMappings(); updateManifestPreview(); });
      row.append(source, target, subPath, remove); list.append(row);
    });
  }

  function renderInstallers() {
    const list = $("#installers-list"); list.replaceChildren();
    if (!state.installers.length) { list.append(make("div", "empty-subsection", t("form.noInstallers"))); return; }
    state.installers.forEach((installer, index) => {
      const row = make("div", "installer-row");
      const source = document.createElement("select"); source.setAttribute("aria-label", t("form.source")); archiveSourceOptions(source, true, true); source.value = installer.source || ""; source.addEventListener("change", () => { installer.source = source.value; updateManifestPreview(); });
      const type = document.createElement("select"); type.setAttribute("aria-label", t("form.installerType")); INSTALLER_TYPES.forEach((value) => { const option = make("option", null, value.toUpperCase()); option.value = value; type.append(option); }); type.value = installer.type; type.addEventListener("change", () => { installer.type = type.value; updateManifestPreview(); });
      const runAt = document.createElement("select"); runAt.setAttribute("aria-label", t("form.runAt")); RUN_AT_VALUES.forEach((value) => { const option = make("option", null, value); option.value = value; runAt.append(option); }); runAt.value = installer.runAt; runAt.addEventListener("change", () => { installer.runAt = runAt.value; updateManifestPreview(); });
      const remove = make("button", "remove-row", "×"); remove.type = "button"; remove.setAttribute("aria-label", "Remove installer"); remove.addEventListener("click", () => { state.installers.splice(index, 1); renderInstallers(); updateManifestPreview(); });
      row.append(source, type, runAt, remove); list.append(row);
    });
  }

  function getTimestampPair(existing) {
    if (state.mode === "edit") {
      const manual = $("input[name=edit-timestamp-mode]:checked")?.value === "manual";
      if (!manual) return { createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
      return { createdAt: toIso($("#edit-created-at").value), updatedAt: toIso($("#edit-updated-at").value) };
    }
    const automatic = $("input[name=timestamp-mode]:checked")?.value !== "manual";
    if (automatic) {
      const now = new Date().toISOString();
      return { createdAt: existing?.createdAt || now, updatedAt: now };
    }
    return { createdAt: toIso($("#created-at").value), updatedAt: toIso($("#updated-at").value) };
  }

  function getInfoValues() {
    const imageUrl = $("#plugin-image-url").value.trim();
    return {
      id: $("#plugin-id").value.trim(),
      name: $("#plugin-name").value.trim(),
      description: $("#plugin-description").value.trim(),
      type: $("#plugin-type").value,
      imageUrl: imageUrl || null,
      tags: $("#plugin-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean).filter((tag, index, values) => values.indexOf(tag) === index)
    };
  }

  function getManifestValues(info, version, timestamps) {
    return {
      schemaVersion: 1,
      plugin: { id: info.id, name: info.name, description: info.description, type: info.type, version, imageUrl: info.imageUrl },
      createdAt: timestamps.createdAt,
      updatedAt: timestamps.updatedAt,
      compatibility: { afterEffectsVersions: [...state.aeVersions] },
      installation: {
        fileMappings: state.mappings.map((mapping) => ({ source: mapping.source, target: mapping.target, subPath: mapping.subPath || "" })),
        installers: state.installers.map((installer) => ({ source: installer.source, type: installer.type, runAt: installer.runAt, requiresConfirmation: true }))
      }
    };
  }

  function updateManifestPreview() {
    if (state.mode === "edit") { $("#manifest-preview").textContent = "{ }"; return; }
    try {
      const info = getInfoValues();
      const version = $("#release-version").value.trim() || "1.0.0";
      const timestamps = getTimestampPair(state.currentPlugin);
      $("#manifest-preview").textContent = JSON.stringify(getManifestValues(info, version, timestamps), null, 2);
    } catch (error) {
      $("#manifest-preview").textContent = "{ }";
    }
  }

  function renderArchiveTree() {
    const tree = $("#archive-tree"); tree.replaceChildren();
    (state.archiveInspection?.entries || []).forEach((entry) => tree.append(make("li", entry.directory ? "is-directory" : null, `${entry.directory ? "▸ " : "• "}${entry.filename}`)));
  }

  async function inspectSelectedArchive() {
    const file = $("#release-zip").files?.[0];
    if (!file) return;
    try {
      state.archiveInspection?.reader?.close?.();
      const inspection = await inspectZip(file);
      state.archiveInspection = inspection;
      $("#archive-inspector").hidden = false;
      $("#archive-size").textContent = `${file.name} · ${formatBytes(file.size)}`;
      $("#archive-status").textContent = "Ready";
      $("#manifest-warning").hidden = !inspection.containsManifest;
      renderArchiveTree(); renderMappings(); renderInstallers(); updateManifestPreview();
    } catch (error) {
      state.archiveInspection = null;
      $("#archive-inspector").hidden = false;
      $("#archive-status").textContent = "";
      $("#archive-size").textContent = "";
      $("#archive-tree").replaceChildren(make("li", null, error.message));
      $("#manifest-warning").hidden = true;
    }
  }

  function renderExistingReleases(plugin) {
    const wrapper = $("#existing-releases");
    const list = $("#release-records");
    list.replaceChildren();
    wrapper.hidden = !plugin?.releases?.length;
    (plugin?.releases || []).forEach((release) => {
      const row = make("div", "release-record");
      const detail = make("div"); detail.append(make("strong", null, `${release.version}${release.version === plugin.latestVersion ? ` · ${t("actions.latest")}` : ""}`), make("small", null, `${formatBytes(release.sizeBytes)} · ${(release.aeVersions || []).join(", ") || t("actions.noCompatibility")}`));
      const actions = make("div", "release-record-actions");
      const rebuild = make("button", "action-button", t("actions.rebuildManifest")); rebuild.type = "button"; rebuild.addEventListener("click", () => rebuildReleaseManifest(plugin, release));
      const remove = make("button", "action-button is-danger", t("actions.deleteArchive")); remove.type = "button"; remove.addEventListener("click", () => removeReleaseArchive(plugin, release));
      actions.append(rebuild, remove); row.append(detail, actions); list.append(row);
    });
  }

  function setDialogText(key, fallback) {
    $("#plugin-dialog-title").textContent = t(key) || fallback;
  }

  function syncDialogLabels() {
    if (!state.mode) return;
    const titleKey = state.mode === "create" ? "form.addTitle" : state.mode === "edit" ? "form.editTitle" : "form.versionTitle";
    const buttonKey = state.mode === "create" ? "form.publish" : state.mode === "edit" ? "form.saveChanges" : "form.publishVersion";
    $("#plugin-dialog-title").textContent = t(titleKey);
    $("#save-plugin-button [data-i18n]").textContent = t(buttonKey);
  }

  function openPluginDialog(mode, plugin = null) {
    if (!state.catalog) return;
    resetForm();
    state.mode = mode;
    state.currentPlugin = plugin;
    const dialog = $("#plugin-dialog");
    if (mode === "create") {
      setDialogText("form.addTitle", "Add plugin");
      $("#save-plugin-button [data-i18n]").textContent = t("form.publish");
      setFormDisabled(false);
    } else if (mode === "edit") {
      setDialogText("form.editTitle", "Edit plugin");
      $("#save-plugin-button [data-i18n]").textContent = t("form.saveChanges");
      setFormDisabled(false);
      $("#release-form-section").classList.add("metadata-only");
      $("#installation-form-section").hidden = true;
      $("#edit-timestamps").hidden = false;
      $("#plugin-name").value = plugin.name || ""; $("#plugin-id").value = plugin.id || ""; $("#plugin-type").value = plugin.type || "plugin"; $("#plugin-description").value = plugin.description || ""; $("#plugin-image-url").value = plugin.imageUrl || ""; $("#plugin-tags").value = (plugin.tags || []).join(", ");
      $("#plugin-id").disabled = true; $("#plugin-id-help").textContent = t("form.idLockedHelp"); state.idManuallyEdited = true; setImagePreview(plugin.imageUrl || ""); renderExistingReleases(plugin);
      $("#edit-created-at").value = toDateTimeLocal(plugin.createdAt); $("#edit-updated-at").value = toDateTimeLocal(plugin.updatedAt);
    } else {
      setDialogText("form.versionTitle", "Add version");
      $("#save-plugin-button [data-i18n]").textContent = t("form.publishVersion");
      $("#plugin-form").classList.add("mode-version");
      $("#plugin-name").value = plugin.name || ""; $("#plugin-id").value = plugin.id || ""; $("#plugin-type").value = plugin.type || "plugin"; $("#plugin-description").value = plugin.description || ""; $("#plugin-image-url").value = plugin.imageUrl || ""; $("#plugin-tags").value = (plugin.tags || []).join(", ");
      setFormDisabled(true); $("#release-version").disabled = false; $("#release-zip").disabled = false; $("#ae-version-input").disabled = false; $("#release-notes").disabled = false; $("#plugin-id-help").textContent = t("form.idLockedHelp"); setImagePreview(plugin.imageUrl || "");
    }
    $("#plugin-dialog").showModal();
    updateManifestPreview();
  }

  function closePluginDialog() {
    const dialog = $("#plugin-dialog");
    if (dialog?.open) dialog.close();
    state.archiveInspection?.reader?.close?.();
    state.archiveInspection = null;
  }

  function validateForm() {
    const info = getInfoValues();
    if (!info.name || !info.description) return t("form.required");
    if (!isValidId(info.id)) return t("form.invalidId");
    if (state.mode === "create" && (state.catalog?.plugins || []).some((plugin) => plugin.id === info.id)) return t("form.duplicateId");
    if (!TYPE_VALUES.includes(info.type)) return t("form.type");
    if (!isValidImageUrl(info.imageUrl)) return t("form.invalidImage");
    if (state.mode === "edit") {
      if ($("input[name=edit-timestamp-mode]:checked")?.value === "manual" && (!toIso($("#edit-created-at").value) || !toIso($("#edit-updated-at").value))) return t("form.manualDatesRequired");
      return null;
    }
    const version = $("#release-version").value.trim();
    if (!version) return t("form.invalidVersion");
    const pluginForVersion = state.mode === "version" ? state.currentPlugin : null;
    if ((pluginForVersion?.releases || []).some((release) => release.version === version)) return t("form.duplicateVersion");
    if (!state.archiveInspection) return t("form.noArchive");
    if (state.archiveInspection.containsManifest && !$("#replace-manifest").checked) return t("form.manifestReplaceRequired");
    const entryNames = new Set(state.archiveInspection.entries.map((entry) => entry.filename));
    if (state.mappings.some((mapping) => !entryNames.has(mapping.source) || !TARGET_VALUES.includes(mapping.target) || (mapping.target === "CUSTOM" && !isSafeRelativePath(mapping.subPath)))) return t("form.invalidMapping");
    if (state.installers.some((installer) => !entryNames.has(installer.source) || !INSTALLER_TYPES.includes(installer.type) || !RUN_AT_VALUES.includes(installer.runAt) || !/\.(exe|msi|reg)$/i.test(installer.source))) return t("form.invalidInstaller");
    if (state.mode === "edit" && $("input[name=edit-timestamp-mode]:checked")?.value === "manual" && (!toIso($("#edit-created-at").value) || !toIso($("#edit-updated-at").value))) return t("form.manualDatesRequired");
    if (state.mode !== "edit" && $("input[name=timestamp-mode]:checked")?.value === "manual" && (!toIso($("#created-at").value) || !toIso($("#updated-at").value))) return t("form.manualDatesRequired");
    return null;
  }

  function createRelease(info, manifest, finalZip, timestamps) {
    const version = manifest.plugin.version;
    const archivePath = `plugins/${info.id}/${version}.zip`;
    return {
      version,
      sizeBytes: finalZip.size,
      aeVersions: [...state.aeVersions],
      archivePath,
      downloadUrl: `https://huggingface.co/datasets/${API_CONFIG.HF_REPO_NAME}/resolve/main/${archivePath}`,
      manifestFile: "manifest.json",
      createdAt: timestamps.createdAt,
      updatedAt: timestamps.updatedAt,
      releaseNotes: $("#release-notes").value.trim()
    };
  }

  function mergeNewRelease(catalog, pluginInfo, release, mode) {
    const next = { ...catalog, plugins: catalog.plugins.map((plugin) => ({ ...plugin, releases: Array.isArray(plugin.releases) ? [...plugin.releases] : [] })) };
    const existingIndex = next.plugins.findIndex((plugin) => plugin.id === pluginInfo.id);
    if (mode === "create" && existingIndex >= 0) {
      if (next.plugins[existingIndex].releases.some((candidate) => candidate.archivePath === release.archivePath)) return next;
      throw new Error(t("form.duplicateId"));
    }
    if (mode === "create") {
      next.plugins.push({ ...pluginInfo, createdAt: release.createdAt, updatedAt: release.updatedAt, latestVersion: release.version, releases: [release] });
      return next;
    }
    if (existingIndex < 0) throw new Error(t("form.duplicateId"));
    const plugin = next.plugins[existingIndex];
    if (plugin.releases.some((candidate) => candidate.archivePath === release.archivePath)) return next;
    plugin.releases.push(release);
    if (compareVersions(release.version, plugin.latestVersion) > 0) plugin.latestVersion = release.version;
    plugin.updatedAt = release.updatedAt;
    next.plugins[existingIndex] = plugin;
    return next;
  }

  async function saveCatalogReliable(nextCatalog, message, reconcile) {
    try {
      const result = await saveCatalog(state.githubToken, nextCatalog, state.catalogSha, message);
      state.catalog = result.catalog; state.catalogSha = result.sha; renderDashboard(); return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && reconcile) {
        showAlert(t("form.catalogConflict"));
        const latest = await loadCatalog(state.githubToken);
        const merged = reconcile(latest.catalog);
        const result = await saveCatalog(state.githubToken, merged, latest.sha, message);
        state.catalog = result.catalog; state.catalogSha = result.sha; renderDashboard(); return result;
      }
      throw error;
    }
  }

  async function publishRelease(info, mode) {
    const timestamps = getTimestampPair(mode === "version" ? state.currentPlugin : null);
    const manifest = getManifestValues(info, $("#release-version").value.trim(), timestamps);
    const finalZip = await buildArchive(state.archiveInspection, manifest, $("#replace-manifest").checked, (progress) => {
      const percent = Math.round((progress.current / progress.total) * 100);
      showAlert(`Preparing archive… ${percent}%`);
    });
    const release = createRelease(info, manifest, finalZip, timestamps);
    const remotePaths = await listArchivePaths(state.hfToken);
    if (remotePaths.includes(release.archivePath)) {
      const replace = await confirmAction(t("form.archiveExists").replace("{path}", release.archivePath));
      if (!replace) return;
    }
    showAlert("Uploading archive…");
    await uploadArchive(state.hfToken, release.archivePath, finalZip, `${mode === "version" ? "Add" : "Add"} ${info.name} ${release.version}`, (event) => {
      if (event?.status) showAlert(`Uploading archive… ${event.status}`);
    });
    const next = mergeNewRelease(state.catalog, info, release, mode);
    try {
      await saveCatalogReliable(next, `${mode === "version" ? "Add" : "Add"} ${info.name} ${release.version}`, (latest) => mergeNewRelease(latest, info, release, mode));
      closePluginDialog();
      showAlert(mode === "version" ? t("dashboard.versionPublished") : t("dashboard.pluginPublished"), "info");
    } catch (error) {
      state.pendingCatalogSync = { catalog: next, info, release, mode };
      closePluginDialog();
      showAlert(t("dashboard.archiveUploadedCatalogFailed"), "error", { label: t("dashboard.retryCatalog"), handler: retryCatalogSync });
      throw error;
    }
  }

  async function saveMetadata(info) {
    const timestamps = getTimestampPair(state.currentPlugin);
    const updated = { ...state.currentPlugin, ...info, createdAt: state.currentPlugin.createdAt || timestamps.createdAt, updatedAt: timestamps.updatedAt, releases: state.currentPlugin.releases || [], latestVersion: state.currentPlugin.latestVersion || state.currentPlugin.releases?.[0]?.version || "" };
    const next = { ...state.catalog, plugins: state.catalog.plugins.map((plugin) => plugin.id === updated.id ? updated : plugin) };
    await saveCatalogReliable(next, `Update ${updated.name} metadata`, (latest) => ({ ...latest, plugins: latest.plugins.map((plugin) => plugin.id === updated.id ? { ...plugin, ...updated, releases: plugin.releases || [] } : plugin) }));
    closePluginDialog(); showAlert(t("dashboard.catalogSaved"));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (state.busy) return;
    const error = validateForm();
    if (error) { $("#form-error").hidden = false; $("#form-error").textContent = error; return; }
    state.busy = true;
    setBusy($("#save-plugin-button"), true);
    try {
      const info = getInfoValues();
      if (state.mode === "edit") await saveMetadata(info);
      else await publishRelease(info, state.mode);
    } catch (error) {
      $("#form-error").hidden = false; $("#form-error").textContent = humanError(error);
    } finally {
      state.busy = false;
      setBusy($("#save-plugin-button"), false);
    }
  }

  async function retryCatalogSync() {
    const pending = state.pendingCatalogSync;
    if (!pending) return;
    try {
      const latest = await loadCatalog(state.githubToken);
      let merged;
      let message;
      if (pending.kind === "manifest-rebuild") {
        merged = { ...latest.catalog, plugins: latest.catalog.plugins.map((plugin) => plugin.id === pending.pluginId ? { ...plugin, updatedAt: pending.release.updatedAt, releases: (plugin.releases || []).map((release) => release.archivePath === pending.release.archivePath ? pending.release : release) } : plugin) };
        message = `Rebuild ${pending.pluginId} ${pending.release.version} manifest`;
      } else {
        merged = mergeNewRelease(latest.catalog, pending.info, pending.release, pending.mode);
        message = `${pending.mode === "version" ? "Add" : "Add"} ${pending.info.name} ${pending.release.version}`;
      }
      const result = await saveCatalog(state.githubToken, merged, latest.sha, message);
      state.catalog = result.catalog; state.catalogSha = result.sha; state.pendingCatalogSync = null; renderDashboard(); showAlert(t("dashboard.catalogSynced"));
    } catch (error) {
      showAlert(`${t("dashboard.archiveUploadedCatalogFailed")} ${humanError(error)}`, "error", { label: t("dashboard.retryCatalog"), handler: retryCatalogSync });
    }
  }

  async function removePlugin(plugin) {
    const confirmed = await confirmAction(t("form.removeCatalog").replace("{name}", plugin.name || plugin.id));
    if (!confirmed) return;
    const next = { ...state.catalog, plugins: state.catalog.plugins.filter((candidate) => candidate.id !== plugin.id) };
    try {
      await saveCatalogReliable(next, `Remove ${plugin.name || plugin.id} from catalog`, (latest) => ({ ...latest, plugins: latest.plugins.filter((candidate) => candidate.id !== plugin.id) }));
      showAlert(t("dashboard.pluginRemoved"));
    } catch (error) { showAlert(humanError(error), "error"); }
  }

  async function removeReleaseArchive(plugin, release) {
    const confirmed = await confirmAction(t("form.deleteArchive").replace("{path}", release.archivePath));
    if (!confirmed) return;
    try {
      await deleteArchive(state.hfToken, release.archivePath);
      const next = { ...state.catalog, plugins: state.catalog.plugins.map((candidate) => {
        if (candidate.id !== plugin.id) return candidate;
        const releases = (candidate.releases || []).filter((item) => item.archivePath !== release.archivePath);
        return { ...candidate, releases, latestVersion: releases.length ? releases.sort((a, b) => compareVersions(b.version, a.version))[0].version : "", updatedAt: new Date().toISOString() };
      }) };
      await saveCatalogReliable(next, `Remove ${plugin.name} ${release.version} archive`, (latest) => ({ ...latest, plugins: latest.plugins.map((candidate) => candidate.id === plugin.id ? { ...candidate, releases: (candidate.releases || []).filter((item) => item.archivePath !== release.archivePath), updatedAt: new Date().toISOString() } : candidate) }));
      renderExistingReleases(state.catalog.plugins.find((candidate) => candidate.id === plugin.id));
      showAlert(t("dashboard.archiveDeleted"));
    } catch (error) { showAlert(`Archive deletion completed only if the service confirmed it. ${humanError(error)}`, "error"); }
  }

  async function rebuildReleaseManifest(plugin, release) {
    const confirmed = await confirmAction(t("form.rebuildManifest").replace("{version}", release.version).replace("{path}", release.archivePath));
    if (!confirmed) return;
    try {
      const original = await downloadArchive(state.hfToken, release.archivePath);
      const inspection = await inspectZip(new File([original], `${plugin.id}-${release.version}.zip`, { type: "application/zip" }));
      const oldManifestText = await readZipText(inspection, "manifest.json");
      const oldManifest = oldManifestText ? JSON.parse(oldManifestText) : {};
      const timestamps = { createdAt: release.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
      const manifest = {
        ...oldManifest,
        schemaVersion: 1,
        plugin: { id: plugin.id, name: plugin.name, description: plugin.description, type: plugin.type, version: release.version, imageUrl: plugin.imageUrl || null },
        createdAt: timestamps.createdAt,
        updatedAt: timestamps.updatedAt,
        compatibility: { afterEffectsVersions: Array.isArray(release.aeVersions) ? release.aeVersions : [] },
        installation: oldManifest.installation || { fileMappings: [], installers: [] }
      };
      const rebuilt = await buildArchive(inspection, manifest, true);
      await uploadArchive(state.hfToken, release.archivePath, rebuilt, `Rebuild ${plugin.name} ${release.version} manifest`);
      const updatedRelease = { ...release, sizeBytes: rebuilt.size, updatedAt: timestamps.updatedAt };
      const next = { ...state.catalog, plugins: state.catalog.plugins.map((candidate) => candidate.id === plugin.id ? { ...candidate, updatedAt: timestamps.updatedAt, releases: candidate.releases.map((item) => item.archivePath === release.archivePath ? updatedRelease : item) } : candidate) };
      try {
        await saveCatalogReliable(next, `Rebuild ${plugin.name} ${release.version} manifest`, (latest) => ({ ...latest, plugins: latest.plugins.map((candidate) => candidate.id === plugin.id ? { ...candidate, updatedAt: timestamps.updatedAt, releases: candidate.releases.map((item) => item.archivePath === release.archivePath ? updatedRelease : item) } : candidate) }));
        renderExistingReleases(state.catalog.plugins.find((candidate) => candidate.id === plugin.id)); showAlert(t("dashboard.manifestRebuilt"));
      } catch (error) {
        state.pendingCatalogSync = { kind: "manifest-rebuild", pluginId: plugin.id, release: updatedRelease };
        showAlert(t("dashboard.archiveUploadedCatalogFailed"), "error", { label: t("dashboard.retryCatalog"), handler: retryCatalogSync });
      }
    } catch (error) { showAlert(humanError(error), "error"); }
  }

  function handleCatalogAction(event) {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const plugin = state.catalog?.plugins?.find((candidate) => candidate.id === button.dataset.pluginId);
    if (!plugin) return;
    if (button.dataset.action === "edit") openPluginDialog("edit", plugin);
    if (button.dataset.action === "add-version") openPluginDialog("version", plugin);
    if (button.dataset.action === "remove-catalog") removePlugin(plugin);
  }

  function bindFormEvents() {
    $("#admin-form").addEventListener("submit", (event) => { event.preventDefault(); connect(); });
    $("#disconnect-button").addEventListener("click", disconnect);
    $("#refresh-button").addEventListener("click", refreshCatalog);
    $("#catalog-search").addEventListener("input", renderCatalog);
    ["#type-filter", "#ae-filter", "#sort-filter"].forEach((selector) => $(selector).addEventListener("change", renderCatalog));
    $("#catalog-grid").addEventListener("click", handleCatalogAction);
    $("#catalog-list").addEventListener("click", handleCatalogAction);
    $("#cards-view-button").addEventListener("click", () => { state.view = "cards"; setStoredView(state.view); renderCatalog(); });
    $("#list-view-button").addEventListener("click", () => { state.view = "list"; setStoredView(state.view); renderCatalog(); });
    $("#add-plugin-button").addEventListener("click", () => openPluginDialog("create"));
    $("#empty-add-button").addEventListener("click", () => openPluginDialog("create"));
    $("#plugin-form").addEventListener("submit", handleSubmit);
    $$('[data-close-dialog]').forEach((button) => button.addEventListener("click", closePluginDialog));
    $("#plugin-dialog").addEventListener("cancel", (event) => { event.preventDefault(); closePluginDialog(); });
    $("#plugin-name").addEventListener("input", () => { if (!state.idManuallyEdited) $("#plugin-id").value = slugify($("#plugin-name").value); updateManifestPreview(); });
    $("#plugin-id").addEventListener("input", () => { state.idManuallyEdited = true; updateManifestPreview(); });
    $("#plugin-image-url").addEventListener("input", () => setImagePreview($("#plugin-image-url").value.trim()));
    $("#release-zip").addEventListener("change", inspectSelectedArchive);
    $("#release-version").addEventListener("input", updateManifestPreview);
    $("#release-notes").addEventListener("input", updateManifestPreview);
    $("#replace-manifest").addEventListener("change", updateManifestPreview);
    $("#add-ae-version").addEventListener("click", () => { const input = $("#ae-version-input"); const value = input.value.trim(); if (value && !state.aeVersions.includes(value)) state.aeVersions.push(value); input.value = ""; renderVersionTags(); updateManifestPreview(); });
    $("#ae-version-input").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); $("#add-ae-version").click(); } });
    $$('input[name=timestamp-mode]').forEach((input) => input.addEventListener("change", () => { $("#manual-timestamps").hidden = input.value !== "manual" || !input.checked; updateManifestPreview(); }));
    $$('input[name=edit-timestamp-mode]').forEach((input) => input.addEventListener("change", () => { $("#edit-manual-timestamps").hidden = input.value !== "manual" || !input.checked; }));
    $("#add-mapping").addEventListener("click", () => { state.mappings.push({ source: "", target: "AE_PLUGINS", subPath: "" }); renderMappings(); updateManifestPreview(); });
    $("#add-installer").addEventListener("click", () => { state.installers.push({ source: "", type: "exe", runAt: "MANUAL" }); renderInstallers(); updateManifestPreview(); });
    debugLog("Admin event handlers bound", { connectForm: Boolean($("#admin-form")), dashboardControls: Boolean($("#dashboard-view")) });
  }

  function init() {
    debugLog("Admin init started", { readyState: document.readyState });
    const query = new URLSearchParams(window.location.search);
    if (query.has("github-token") || query.has("hf-token")) {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("github-token");
      cleanUrl.searchParams.delete("hf-token");
      window.history.replaceState({}, document.title, `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
      $("#form-status").textContent = t("admin.urlTokensIgnored");
    }
    bindPasswordToggles();
    bindFormEvents();
    window.AEManagerI18n.init({ onLanguageChange: () => { debugLog("Language changed", { language: document.documentElement.lang }); bindPasswordToggles(); if (state.catalog) renderDashboard(); if (state.mode === "edit" && state.currentPlugin) renderExistingReleases(state.currentPlugin); syncDialogLabels(); renderMappings(); renderInstallers(); updateManifestPreview(); } });
    debugLog("Admin init finished", { i18nAvailable: Boolean(window.AEManagerI18n) });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
}());
