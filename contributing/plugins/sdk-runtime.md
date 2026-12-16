# Plugin runtime helpers for first-party plugins

Contributor notes for SDK runtime helpers that only first-party or official plugins use. The public reference is [Plugin runtime helpers](https://docs.openclaw.ai/plugins/sdk-runtime).

## SQLite

- `startSqliteReadOnlyLocationAsync(path, { signal })` from the private `sqlite-runtime` facade imports an external SQLite database. Snapshot preparation, native flushes, and staging retirement run outside the Gateway thread. Await `preparation.result` to read its private `location`, and always await `preparation.startClose().result` in `finally`, including when preparation fails. Keep readers closed before disposal; cleanup failure rejects instead of reporting a successful import.
- `openOpenClawAgentSqliteWorkerStoreV2` from `sqlite-runtime` admits cold agent storage without a writable native handle. Its required live authority runs inside worker grants and must not read the same database or block. Put same-database predicates in the paired worker transaction. `prepare()` owns creation; `executeExisting` keeps missing storage absent. `terminalSignal` aborts with the terminal failure reason after accepted publications settle; retained consumers must stop reusing the store and reacquire through their admission owner. Idle retirement and `close()` do not abort the signal, and an aborted signal never authorizes replaying an acknowledged or unknown-outcome write.
- `readSqliteDatabaseWriteRevision` (from `sqlite-worker-runtime`): PostgreSQL owners that keep a snapshot across their own commit capture the revision under the writer lock and accept only that commit's advance. Read the scope token before the final revision check.

## Browser meetings

- `registerMeetingPluginRuntime` from `openclaw/plugin-sdk/meeting-plugin-entry` lets official plugins with a custom meeting entry share one runtime between Gateway handlers and the registered live-caption source; both wait for its initial transcript policy.
- The production-private `openclaw/plugin-sdk/meeting-config` subpath exports `resolveMeetingChromeConfig`, `resolveMeetingRealtimeConfig`, and `buildMeetingConfigAudioCommands`. They parse common Chrome, audio, realtime, and provider-map fields from object records without loading meeting engines or transports. The adapter keeps its format aliases, in-call timeout default, realtime instructions, and transcription-provider default.
