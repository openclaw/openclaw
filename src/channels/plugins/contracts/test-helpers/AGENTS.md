# Channel Contract Helper Boundary

## Bundled Plugin Imports

- Use the [shared public surface resolver and mocking rules](../../../../../test/helpers/AGENTS.md#bundled-plugin-imports).
- Use minimal in-memory plugins, not broad `api.ts`, `runtime-api.ts` or `test-api.ts` barrels. When testing a bundled parser itself, load its narrow public module or promote a small public artifact.
