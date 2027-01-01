# Plugin SDK Boundary

## Source Of Truth

See `docs/plugins/` for SDK entrypoints, runtime, migration and architecture. Entry definitions and generated exports follow [Expanding The Boundary](#expanding-the-boundary).

## Boundary Rules

- Expose one supported capability per documented subpath through a small versioned host interface. No convenience barrels, internal shortcuts or default registry access.
- Keep facades cheap and acyclic. Import light contracts eagerly and async helpers from dedicated `*.runtime` paths. Never import one runtime both ways or route contracts through policy modules.
- Share provider families, not vendor wrappers. Export local replay, schema, payload, streaming or transport helpers only with a second consumer.

## Bundled Plugin Imports

- Core and tests use generic capabilities or public surfaces, never private imports or provider shims. Share through `api.ts`, execute through `runtime-api.ts`.
- Hot paths use narrow static `*-api.ts` artifacts backed by the plugin's own helpers.
- Use the [test resolver](../../test/helpers/AGENTS.md#bundled-plugin-imports). [Channel fixtures](../channels/plugins/contracts/test-helpers/AGENTS.md) exclude broad barrels.

## Versioned Required Capabilities

- Follow the [source-comment rule](../../AGENTS.md#design) for SDK exports. Preserve `@deprecated` tags on shipped declarations and document migrations in the [SDK migration guide](../../docs/plugins/sdk-migration.md).
- New required host authority on a shipped parameter needs a versioned type. Keep the old type source-compatible through deprecation, never an authority bypass.
- Bind generic host capabilities to every tool, preparer, callback, approval and native action. Calls may finish after closure, but retained copies must reject new calls. Plugins never reconstruct authority or put vendor authority in generic contracts.
- Get SDK and security owner approval before shortening compatibility, breaking shipped types or widening trust, authority or persistence.

## Verification

- SDK seams affecting lazy loading, hot channel entrypoints, bundled plugin import topology: `pnpm build`.
- Changes that can alter bundled channel startup cost: also run isolated affected-plugin entrypoint profiler:
  `pnpm test:extensions:memory -- --extension <id> --skip-combined --concurrency 1`

## Expanding The Boundary

- Before deprecation, removal or incompatible behavior/security changes, compare public ClawHub and local consumers with [plugin-sdk-impact](../../.agents/skills/plugin-sdk-impact/SKILL.md).
- Migrate bundled/internal callers together, without aliases, barrels or fallback exports. Deprecate unused public exports. Breaking removals/renames require a shipped replacement, announced stable deprecation window and explicit maintainer approval. Only owners approve dates.
- Public subpaths: update `docs/plugins/*`, `scripts/lib/plugin-sdk-entrypoints.json` and `scripts/lib/plugin-sdk-entries.mts`. Run `pnpm plugin-sdk:sync-exports`, `pnpm plugin-sdk:check-exports` and `pnpm plugin-sdk:api:diff` in order.
- Keep deprecated synchronous SQLite members while their records are `removal-pending`. Remove only after a published-plugin artifact sweep confirms migration. Align replacements, actionable warnings and migration guide. No early removal.

## Choose The Capability Surface

Use the first fit:

1. Existing owner, command, skill, plugin or supported integration.
2. Existing contract. Prefer bundles for skills, MCP and config, code plugins for hooks, providers, channels and tools. Keep vendor and feature behavior with their owners. Setup reads manifests or light artifacts, never runtime.
3. Narrow generic SDK/core capability. Migrate implementations and callers together. Review repeated needs instead of adding parallel managers or hooks.
4. Universal core only for fundamental gaps. Explain why extensions fail and what upkeep costs. Hooks need a concrete consumer.
