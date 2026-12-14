# Shared Test Helper Boundary

Follow the [source-comment rule](../../AGENTS.md#design) in test helpers. Keep source text that a helper writes as fixture data intact.

## Bundled Plugin Imports

- Use `src/test-utils/bundled-plugin-public-surface.ts`, never `extensions/**` imports. Check `scripts/check-test-helper-extension-import-boundary.mts`. Keep deep mocks and private paths in plugins.
- For imports, mocks and entrypoints prefer `resolveRelativeBundledPluginPublicModuleId(...)` for IDs and `resolveBundledPluginPublicModulePath(...)` for paths.
- Resolve outside `vi.hoisted(...)`, which can't call imports. If `vi.mock(...)` runs early, pass the resolved ID to `vi.doMock(...)`.
