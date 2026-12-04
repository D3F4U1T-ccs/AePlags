export const RESOURCE_TYPES = ["plugin", "script", "preset", "pack", "installer"];

export const DESTINATIONS = {
  AE_PLUGINS: "The Plug-ins directory inside the selected After Effects installation.",
  ADOBE_MEDIACORE: "The shared Adobe MediaCore plugin directory.",
  AE_SCRIPTS: "The Scripts directory inside the selected After Effects installation.",
  AE_SCRIPTUI_PANELS: "The Scripts/ScriptUI Panels directory.",
  AE_PRESETS: "The Presets directory inside the selected After Effects installation.",
  CEP_EXTENSIONS_SYSTEM: "The system CEP extension directory.",
  CEP_EXTENSIONS_USER: "The current Windows user's CEP extension directory.",
  CUSTOM: "The utility asks the user to select a destination directory."
};

export const DESTINATION_IDS = Object.keys(DESTINATIONS);

export function normalizeRelativePath(value, allowDot = false) {
  const raw = String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!raw || (allowDot && raw === ".")) return allowDot ? "." : "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new Error(`Unsafe path: ${value}`);
  const parts = raw.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error(`Unsafe path: ${value}`);
  return parts.join("/");
}

export function pathRelativeToRoot(path, root) {
  const normalizedPath = normalizeRelativePath(path, true);
  const normalizedRoot = normalizeRelativePath(root, true);
  if (normalizedRoot === ".") return normalizedPath;
  if (normalizedPath === normalizedRoot) return ".";
  if (!normalizedPath.startsWith(`${normalizedRoot}/`)) throw new Error(`Path is outside package root: ${path}`);
  return normalizedPath.slice(normalizedRoot.length + 1);
}

export function pathIsInside(path, parent) {
  const normalizedPath = normalizeRelativePath(path, true);
  const normalizedParent = normalizeRelativePath(parent, true);
  return normalizedParent === "." || normalizedPath === normalizedParent || normalizedPath.startsWith(`${normalizedParent}/`);
}

export function destinationName(id) {
  return String(id || "").replaceAll("_", " ").toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function migrateManifestToV2(oldManifest, fallbackResource, fallbackRoot = ".") {
  if (oldManifest?.schemaVersion === 2 && oldManifest.resource && oldManifest.package && Array.isArray(oldManifest.steps)) return oldManifest;
  const oldResource = oldManifest?.resource || oldManifest?.plugin || {};
  const oldInstallation = oldManifest?.installation || {};
  const steps = [];
  for (const mapping of Array.isArray(oldInstallation.fileMappings) ? oldInstallation.fileMappings : []) {
    const mode = mapping.mode === "contents" ? "contents" : "file";
    const legacyDestination = mapping.destination || mapping.target || "AE_PLUGINS";
    const destination = legacyDestination === "AE_CEP_EXTENSIONS" ? "CEP_EXTENSIONS_SYSTEM" : legacyDestination === "AE_SCRIPTS_STARTUP" ? "AE_SCRIPTS" : legacyDestination;
    steps.push({ id: `step-${String(steps.length + 1).padStart(3, "0")}`, type: "copy", source: mapping.source, destination, mode, targetSubPath: mapping.targetSubPath || mapping.subPath || "" });
  }
  for (const installer of Array.isArray(oldInstallation.installers) ? oldInstallation.installers : []) {
    const installerType = installer.type === "reg" ? "reg" : installer.type === "msi" ? "msi" : "exe";
    steps.push(installerType === "reg"
      ? { id: `step-${String(steps.length + 1).padStart(3, "0")}`, type: "registry", source: installer.source, instructions: installer.instructions || "", requiresConfirmation: true, waitForUser: true }
      : { id: `step-${String(steps.length + 1).padStart(3, "0")}`, type: "installer", source: installer.source, installerType, instructions: installer.instructions || "", requiresConfirmation: true, waitForUser: true });
  }
  return {
    schemaVersion: 2,
    resource: {
      id: oldResource.id || fallbackResource?.id || "resource",
      name: oldResource.name || fallbackResource?.name || "Resource",
      type: RESOURCE_TYPES.includes(oldResource.type) ? oldResource.type : oldResource.type === "cep-extension" ? "plugin" : fallbackResource?.type || "plugin",
      description: typeof oldResource.description === "string" ? oldResource.description : fallbackResource?.description || "",
      imageUrl: oldResource.imageUrl || fallbackResource?.imageUrl || null
    },
    package: { root: oldManifest?.package?.root || fallbackRoot },
    steps,
    cleanup: { removeStagingAfterSuccess: oldManifest?.cleanup?.removeStagingAfterSuccess !== false }
  };
}

export function createManifest({ resource, packageRoot, steps, extras = {} }) {
  const safeRoot = normalizeRelativePath(packageRoot, true);
  const normalizedSteps = steps.map((step, index) => {
    const source = pathRelativeToRoot(step.source, safeRoot);
    const base = { id: `step-${String(index + 1).padStart(3, "0")}`, type: step.type, source };
    if (step.type === "copy") {
      if (!DESTINATION_IDS.includes(step.destination) || !["file", "folder", "contents"].includes(step.mode)) throw new Error("Invalid copy step.");
      const targetSubPath = step.targetSubPath ? normalizeRelativePath(step.targetSubPath) : "";
      return { ...base, destination: step.destination, mode: step.mode, targetSubPath };
    }
    if (step.type === "installer") {
      if (!["exe", "msi"].includes(step.installerType) || !/\.(exe|msi)$/i.test(source)) throw new Error("Invalid installer step.");
      return { ...base, installerType: step.installerType, instructions: step.instructions || "", requiresConfirmation: true, waitForUser: true };
    }
    if (step.type === "registry") {
      if (!/\.reg$/i.test(source)) throw new Error("Invalid registry step.");
      return { ...base, instructions: step.instructions || "", requiresConfirmation: true, waitForUser: true };
    }
    throw new Error(`Unsupported installation step type: ${step.type}`);
  });
  return {
    ...extras,
    schemaVersion: 2,
    resource: {
      id: resource.id,
      name: resource.name,
      type: resource.type,
      description: resource.description || "",
      imageUrl: resource.imageUrl || null
    },
    package: { root: safeRoot },
    steps: normalizedSteps,
    cleanup: { removeStagingAfterSuccess: true }
  };
}

export function isInstallerFile(path) {
  return /\.(exe|msi|reg)$/i.test(String(path || ""));
}

export function installerTypeForPath(path) {
  const extension = String(path || "").split(".").pop()?.toLowerCase();
  return extension === "msi" ? "msi" : extension === "reg" ? "reg" : "exe";
}
