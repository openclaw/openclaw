# Channel Contract Helper Boundary

Follow the [source-comment rule](../../../../../AGENTS.md#design) in contract helpers. Preserve the sample payloads and target IDs used as parser inputs.

## Bundled Plugin Imports

- Use the [shared public surface resolver and mocking rules](../../../../../test/helpers/AGENTS.md#bundled-plugin-imports).
- Use minimal in-memory plugins, not barrels. Test bundled parsers through narrow public modules or promote a light artifact.
