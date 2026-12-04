# Catalog migration note: V1 to V2

`plugins.json` remains the catalog filename and continues to expose a top-level `plugins` array. Its schema version changes from `1` to `2`.

The admin dashboard performs a read-only migration in memory when it loads a V1 catalog. It does not write GitHub on page load. A migration preview appears before the first V2 write; the administrator must choose **Write catalog V2**.

Each old release receives an internal ID such as `r0001`. The old semantic `version` is not copied into the V2 release model. Resource IDs, display metadata, release archive paths, download URLs, file sizes, and timestamps are retained. `cep-extension` becomes `plugin`; `tags` and `aeVersions` are not carried into V2.

Existing Hugging Face ZIP files are not deleted or rewritten by catalog migration. A V1 `manifest.json` inside one of those archives is read and converted only when that release is opened for editing and the administrator explicitly confirms replacement of the existing archive.
