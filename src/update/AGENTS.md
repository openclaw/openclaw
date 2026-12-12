# Update owner

`src/update/` owns updates of Git checkouts and npm, pnpm and Bun global installs on Linux, macOS and Windows. The Gateway's `update.run` and `openclaw update` both call it. The flow and the rules for changes are in the [update implementation contract](../../docs/install/updating.md#update-implementation-contract); read it before you change update behavior.

- Preflight must refuse before any mutation and explain why. Build in a separate release directory while the Gateway serves. Check config and plugin surfaces from the target’s serving directory.
- All sources attach the serving release and service to the launcher once (`attach-launcher.ts`); convert shipped services on first update. Publish, record the trial and request one restart. A seeded desktop release publishes itself without opening state (`update publish-app`).
- Keep `launcher.ts` frozen, with Node built-ins only. It starts the trial, commits on ready or rolls back. The switched Gateway records the outcome.

- Fix release-update behavior here, not in the legacy update code. The legacy code and its limits are in [the bridge rules](../cli/update-cli/AGENTS.md).
- If a legacy fix also applies to release updates, fix both in the same PR.
