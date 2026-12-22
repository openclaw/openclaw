---
summary: "When deprecated plugin SDK surfaces become eligible for removal"
read_when:
  - You need the removal date or gate for an SDK subpath you import
  - You are planning migration work around a compatibility window
title: "Removal timeline"
sidebarTitle: "Removal timeline"
---

The dates and gates that govern when deprecated surfaces become removable. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

`pnpm plugin-sdk:surface:check` enforces the latest stable release's committed
typed public surface independently of export-count budgets. Removing a shipped
subpath or named export needs a covering `deprecated` or `removed` record with a
`removeAfter` date strictly before the current UTC date. A `removal-pending`
date schedules owner review and keeps the subpath and its members protected. A
`removalGate` alone does not authorize removal. Packaged private runtime facades
without a `types` export condition are not typed-public contracts and are
excluded.

## Removal timeline

| When                                                     | What happens                                                                                                                                                                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Now**                                                  | Warning-capable deprecated surfaces emit runtime warnings; repository guards reject deprecated SDK imports from core and bundled plugins.                                                                             |
| **Pending owner decision**                               | Records without `removeAfter` or `removalGate` remain deprecated and ineligible until their owner publishes a gate.                                                                                                   |
| **Day after a `deprecated` record's `removeAfter` date** | At 00:00 UTC, that record becomes date-eligible and `pnpm plugins:boundary-report --fail-on-eligible-compat` exits non-zero. The date itself is the final compatibility day.                                          |
| **A `removal-pending` record's `removeAfter` date**      | At 00:00 UTC, the report marks the record due for review and lists its blockers. It does not trigger the compatibility fail flag.                                                                                     |
| **2026-12-31 — final SQLite compatibility day**          | Deprecated synchronous SQLite-backed members retain their released contracts through this date. Migrate to the documented async/V2 replacements before upgrading to the January removal release.                      |
| **First January 2027 stable release**                    | Remove the dated synchronous SQLite compatibility members after the next stable release ships the warnings and migration guide. No SDK major is required. The date gate first permits removal on January 1, 2027 UTC. |
| **Other ordinary stable release gates**                  | `inbound-reply-dispatch` and deprecated Mention Inbox signatures retain separate, undated `stable-deprecation-period` gates. Their owners must announce a window and authorize removal.                               |

Registry-backed removal windows for the remaining public SDK surfaces. Main
deprecation metadata does not prove a warning shipped in stable: the next stable
release must announce the window and ship the warnings and migration
instructions, and the surface guard must still see a reached date. See the
[complete member migration table](/plugins/sdk-migration/sqlite-async),
[awaited migration instructions](/plugins/sdk-migration/how-to-migrate), and
[transcript and TTS replacements](/plugins/sdk-migration/async-transcript-and-tts).

| Removal gate                            | Tier                                      | SDK subpaths                                                                                                                                                                                                                |
| --------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026-12-31`; first January 2027 stable | Final compatibility day / removal release | Synchronous SQLite-backed session/transcript, plugin-state, binding, auth/provider, channel/approval, workspace, proxy-capture, skill-discovery, runtime-config and TTS preparation APIs documented in the migration guide. |
| Later ordinary stable release — TBD     | Owner migration required                  | `inbound-reply-dispatch` and deprecated Mention Inbox signatures have separate undated windows.                                                                                                                             |
| `2026-10-01`                            | Media legacy projection                   | `agent-media-payload`, plus the non-subpath `MsgContext Media*` fields, channel inbound media payload builders, `buildMediaPayload`, hook media aliases, and `{{Media*}}` templates                                         |

## Retired surfaces

These surfaces were removed early with explicit SDK-owner approval. Each
decision closed the compatibility window; it does not certify that every
external plugin migrated. Upgrade affected plugins before you load them on a
host that contains the removal.

| Retired                                                                                                                                      | Date                              | Replacement                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Former July 30 rows: unused subpaths, earlier compatibility aliases, bundled-only modules (now private-local build mappings)                 | Early sweep (former July 30 gate) | Focused public subpaths                                                                                                                                                                                                                                  |
| `agent-config-primitives`, `channel-logging`, `channel-secret-runtime`, `channel-streaming`, `group-access`, `matrix`, `text-runtime`, `zod` | August 2026                       | The focused replacements in the [Plugin SDK subpath catalog](/plugins/sdk-subpaths). Import `zod` from the `zod` package.                                                                                                                                |
| beta.5 whole-session-store bridge exports and package-root whole-store aliases                                                               | September 30, 2026                | Scoped row and transcript-identity APIs. `session-store-runtime` and `resolveStorePath` stay supported. See [removed session APIs](/plugins/sdk-migration/removed-surfaces#removed-session-and-transcript-file-apis).                                    |
| `channel-lifecycle`, `channel-message`, `channel-reply-pipeline`, `config-runtime`, `infra-runtime` and their compatibility aliases          | September 30, 2026                | [Channel import mappings](/plugins/sdk-migration/import-paths#retained-channel-facade-mappings) and [config and infrastructure migration](/plugins/sdk-migration/how-to-migrate). System-event snapshots use `openclaw/plugin-sdk/system-event-runtime`. |
| `command-auth`, `discord`, `telegram-account`                                                                                                | October 2, 2026                   | [Command and channel facade replacements](/plugins/sdk-migration/import-paths#removed-command-and-channel-facades)                                                                                                                                       |

The supported-plugin cutoff for the session-store bridge excludes
`v2026.7.1-beta.5` and every release that still imports those bridge exports or
package-root whole-store aliases. `inbound-reply-dispatch` stays available until
owner-authorized removal in a later stable release.

Bundled-plugin migration does not prove that every external caller can use a
path-only replacement. Migrate the functions with verified typed-public
mappings. Adapt the caller where a removed named type or required behavior has
no public replacement. Do not substitute a private-local host export. Run
`pnpm plugins:boundary-report` to see the dates, gates, and blockers for the
surfaces your plugin uses.
