# Shared Test Helper Boundary

## Bundled Plugin Imports

- Resolve public surfaces through `src/test-utils/bundled-plugin-public-surface.ts`, never direct `extensions/**` imports. See `scripts/check-test-helper-extension-import-boundary.mts`.
- For dynamic imports, mocks and entrypoints, prefer `resolveRelativeBundledPluginPublicModuleId(...)` for IDs and `resolveBundledPluginPublicModulePath(...)` for paths.
- Resolve IDs outside `vi.hoisted(...)`; never call imported helpers inside it. If `vi.mock(...)` runs too early, use `vi.doMock(...)` with the resolved ID.
- Keep private `src/**` knowledge and deep mocks in the owning plugin.
