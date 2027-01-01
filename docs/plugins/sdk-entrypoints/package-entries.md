---
summary: "package.json openclaw source and runtime entry fields and their resolution order"
title: "Plugin SDK package entries"
sidebarTitle: "Package entries"
read_when:
  - You are declaring extensions, setupEntry, or their runtime peers
  - You need the built-JavaScript peer resolution order
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## Package entries

Installed plugins point `package.json` `openclaw` fields at both source and
built entries:

```json
{
  "openclaw": {
    "extensions": ["./src/index.ts"],
    "runtimeExtensions": ["./dist/index.js"],
    "setupEntry": "./src/setup-entry.ts",
    "runtimeSetupEntry": "./dist/setup-entry.js"
  }
}
```

- `extensions` and `setupEntry` are source entries, used for workspace and git
  checkout development.
- `runtimeExtensions` and `runtimeSetupEntry` select the built entries instead
  of the corresponding source entries.
- `runtimeExtensions`, when present, must match `extensions` in array length
  (entries pair positionally). `runtimeSetupEntry` requires `setupEntry`.
- If a declared runtime file is missing, installation fails and discovery reports
  a packaging error. OpenClaw does not fall back to source.
- Without a runtime entry, package discovery looks for matching JavaScript under
  `dist/` first, then beside the TypeScript source. For `src/` entries it checks
  both `dist/` and `dist/src/`. `.mts` prefers `.mjs`, `.cts` prefers `.cjs`, and
  `.ts` and `.tsx` try `.js`, `.mjs`, then `.cjs`.
- Installed packages need compiled output for TypeScript extension and setup
  entries. Missing output is a packaging error.
- Workspace plugins, explicit local load paths, untracked local plugin
  directories, and linked source checkouts can run TypeScript when no runtime
  entry is declared. Workspace discovery does not look for built output.
- A `plugins.load.paths` entry that points inside OpenClaw's own bundled plugin
  tree loads as that bundled plugin.
- All entry paths, including source entries, must stay inside the plugin package
  directory.
