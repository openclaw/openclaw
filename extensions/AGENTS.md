# Extensions Boundary

## Public Contracts

Use the [SDK guide](../src/plugin-sdk/AGENTS.md), `src/plugin-sdk/channel-contract.ts` and the building, channel, provider and manifest guides in `docs/plugins/`. Bundled and external plugins share one boundary.

## Boundary Rules

- Follow the [source-comment rule](../AGENTS.md#design) in plugin source, including JSDoc prose. Express plugin contracts in SDK types and contract tests.
- Import OpenClaw only via `openclaw/plugin-sdk/*` or local barrels. Keep `src/**`, `onboard.ts` and helpers private. Share through `api.ts` per [SDK import rules](../src/plugin-sdk/AGENTS.md#bundled-plugin-imports). Check `pnpm lint:extensions:no-src-outside-plugin-sdk` and `pnpm lint:extensions:no-relative-outside-package`.
- Discover and set up from `openclaw.plugin.json` and package `openclaw` metadata. Activate only targeted plugins. No global seeding or import side effects.
- Declare and provide runtime dependencies and peers in the importing plugin, not root unless root or its distribution imports them. Repair at install/update/Doctor, never runtime. Test ownership in `package-manifest.contract.test.ts` and `extension-runtime-dependencies.contract.test.ts`, not plugin E2E.
- Plugins own vendor behavior, auth, onboarding and catalog selection. Core owns shared sign-in and native consent. Support Models and `/login <provider>` through the running Gateway without terminal steps or restart. Save connections only, never catalog rows in config or `models.json`.
- Native CLIs own login, tokens and menus. Read status and menus without token copies or static tables.
- Distinguish unavailable models, funding, expired auth and quota. Give the next step. Model refusals never trigger sign-in or key cooldown.
- Use named SDK family helpers for stream wrapping, replay, schemas and payloads, not inline options. On second use extract and migrate both callers together. One helper sets attribution headers on discovery and every transport.
- Work outliving its caller needs a service capability active at deferred start. Never retain or extend caller-bound Gateway handles.

## Expanding The Boundary

- Add or replace a typed SDK subpath per [SDK expansion](../src/plugin-sdk/AGENTS.md#expanding-the-boundary), never import core.
- First-party plugins ship with the host. Support only that version, without probes, fallbacks or adapters. Third parties follow SDK deprecation policy.
