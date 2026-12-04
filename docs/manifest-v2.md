# AE Manager Manifest V2

Manifest V2 is the source of truth for the Windows AE Manager utility. The web admin creates this file automatically at the root of every newly generated ZIP archive. Administrators do not need to edit JSON.

## Canonical shape

```json
{
  "schemaVersion": 2,
  "resource": {
    "id": "flow",
    "name": "Flow",
    "type": "plugin",
    "description": "Smooth animation creator",
    "imageUrl": null
  },
  "package": {
    "root": "Flow 1.5.2"
  },
  "steps": [
    {
      "id": "step-001",
      "type": "copy",
      "source": "Flow",
      "destination": "CEP_EXTENSIONS_SYSTEM",
      "mode": "folder",
      "targetSubPath": ""
    },
    {
      "id": "step-002",
      "type": "installer",
      "source": "Setup.exe",
      "installerType": "exe",
      "instructions": "Follow the installer wizard.",
      "requiresConfirmation": true,
      "waitForUser": true
    }
  ],
  "cleanup": {
    "removeStagingAfterSuccess": true
  }
}
```

All `steps[].source` paths are relative to `package.root`. `package.root` is `"."` when the archive has no selected wrapper folder. The archive can retain its original outer folders; the admin builder never flattens paths automatically.

## Resource types

The allowed resource categories are `plugin`, `script`, `preset`, `pack`, and `installer`. CEP is not a resource category. CEP is represented by the installation destination `CEP_EXTENSIONS_SYSTEM` or `CEP_EXTENSIONS_USER`.

## Installation destinations

| ID | Meaning |
| --- | --- |
| `AE_PLUGINS` | Plug-ins directory inside the selected After Effects installation. |
| `ADOBE_MEDIACORE` | Shared Adobe MediaCore plugin directory. |
| `AE_SCRIPTS` | Scripts directory inside the selected AE installation. |
| `AE_SCRIPTUI_PANELS` | `Scripts/ScriptUI Panels` directory. |
| `AE_PRESETS` | Presets directory inside the selected AE installation. |
| `CEP_EXTENSIONS_SYSTEM` | System CEP extension directory. |
| `CEP_EXTENSIONS_USER` | Current Windows user's CEP extension directory. |
| `CUSTOM` | The utility asks the user to choose a destination directory. |

The manifest never stores an administrator's absolute Windows path or username. The receiving Windows utility resolves these stable IDs locally.

## Step types

### `copy`

```json
{
  "id": "step-001",
  "type": "copy",
  "source": "Flow",
  "destination": "CEP_EXTENSIONS_SYSTEM",
  "mode": "folder",
  "targetSubPath": ""
}
```

`mode` is `file`, `folder`, or `contents`. `folder` preserves the selected folder name. `contents` copies only its contents while retaining internal subfolders. `file` copies one selected file. `targetSubPath` is an optional relative path below the resolved destination.

### `installer`

Installer steps are supported for `.exe` and `.msi` files. They are always interactive:

```json
{
  "id": "step-002",
  "type": "installer",
  "source": "Setup.exe",
  "installerType": "exe",
  "instructions": "Close After Effects.\nRun the installer and choose the appropriate destination.",
  "requiresConfirmation": true,
  "waitForUser": true
}
```

The utility displays the instructions, lets the user launch the installer in a separate interactive process, and waits for an explicit “I finished installation — Continue” action. It must not continue only because the launcher process exited. No silent arguments, license bypasses, hidden execution, or public license keys are supported.

### `registry`

`.reg` files use an explicit registry step:

```json
{
  "id": "step-003",
  "type": "registry",
  "source": "Settings.reg",
  "instructions": "This file changes Windows Registry settings.",
  "requiresConfirmation": true,
  "waitForUser": true
}
```

The utility must show the file and intended action, require confirmation, and use normal Windows Registry Editor interaction. It must never import silently.

## File states and archive generation

Every Explorer item has one of three effective states:

- `Install`: an explicit copy, installer, or registry step is generated.
- `Keep in archive only`: the source remains in the ZIP but is not installed. This is the default.
- `Exclude from final package`: the source is omitted from the generated ZIP.

Folder assignments inherit recursively. An explicit child assignment overrides its parent, including restoring a child to archive-only inside an excluded or installed folder. Collapsing a folder does not change its state.

The final ZIP contains exactly one authoritative `manifest.json` at its archive root. If a source archive has a manifest at the selected package root, its configuration is loaded into the visual editor and the source copy is removed before the new root manifest is written. Unrelated files remain in place.

The Explorer's **Install** context-menu action chooses the safe V2 step automatically: folders become `copy` steps, ordinary files become `copy`/`file` steps, `.exe` and `.msi` files become interactive `installer` steps, and `.reg` files become confirmed `registry` steps. It does not introduce an undocumented execution type.

## Safety rules

Source paths are normalized with forward slashes and rejected if absolute, drive-qualified, empty-segment, or traversal paths. The catalog stores only relative archive paths. Tokens remain in browser memory and are not included in catalog data, manifests, archives, logs, localStorage, or sessionStorage.

## V1 migration

The first catalog load detects `schemaVersion: 1` without rewriting it. The dashboard shows a migration preview and requires confirmation before the first schema V2 catalog write. Migration:

- preserves resource IDs, names, descriptions, image URLs, archive paths, download URLs, sizes, and dates;
- converts `cep-extension` to `plugin`;
- generates internal release IDs (`r0001`, `r0002`, …);
- removes old tags, AE compatibility fields, and manually entered version fields from the new catalog model;
- keeps existing Hugging Face archives untouched;
- does not rewrite V1 manifests inside existing ZIPs.

Existing V1 ZIPs are migrated only when an administrator explicitly opens and republishes a release. The visual editor shows the migrated installation configuration before publishing.
