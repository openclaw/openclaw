---
summary: "When deprecated plugin SDK surfaces become eligible for removal"
read_when:
  - You need the removal date or gate for an SDK subpath you import
  - You are planning migration work around a compatibility window
title: "Removal timeline"
sidebarTitle: "Removal timeline"
---

When deprecated APIs can be removed. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Removal timeline

| Date                                  | What it affects                                                                                                                                                                                                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **2026-12-31**                        | Final compatibility day for the synchronous SQLite-backed APIs: session and transcript, plugin state, bindings, auth and provider, channel and approval, workspace, proxy capture, skill discovery, runtime config, and TTS preparation. Migrate before you upgrade past it. |
| **First January 2027 stable release** | Those synchronous APIs are removed, without an SDK major version.                                                                                                                                                                                                            |
| **2026-10-01** (review date)          | Media legacy projection: `agent-media-payload`, `MsgContext Media*` fields, channel inbound media payload builders, `buildMediaPayload`, hook media aliases, and `{{Media*}}` templates. They stay until a published-plugin sweep is clean.                                  |
| **No date yet**                       | `inbound-reply-dispatch` and the deprecated Mention Inbox signatures. A removal window will be announced first.                                                                                                                                                              |

For replacements, see the [SQLite member table](/plugins/sdk-migration/sqlite-async),
[migration steps](/plugins/sdk-migration/how-to-migrate), and
[transcript and TTS helpers](/plugins/sdk-migration/async-transcript-and-tts). Other
retained APIs are in the [compatibility records](/plugins/sdk-migration/compatibility-policy).

From an OpenClaw checkout, `pnpm plugins:boundary-report` lists dates and blockers.
See [boundary report](/plugins/sdk-migration/compatibility-policy#boundary-report).

## Retired surfaces

These surfaces are gone. Upgrade affected plugins before you upgrade the host.

| Retired                                                                                                                                      | Date               | Replacement                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unused subpaths, earlier compatibility aliases, and bundled-only modules                                                                     | July 2026          | Focused public subpaths                                                                                                                                                                                                                                  |
| `agent-config-primitives`, `channel-logging`, `channel-secret-runtime`, `channel-streaming`, `group-access`, `matrix`, `text-runtime`, `zod` | August 2026        | The focused replacements in the [Plugin SDK subpath catalog](/plugins/sdk-subpaths). Import `zod` from the `zod` package.                                                                                                                                |
| beta.5 whole-session-store bridge exports and package-root whole-store aliases                                                               | September 30, 2026 | Scoped row and transcript-identity APIs. `session-store-runtime` and `resolveStorePath` stay supported. See [removed session APIs](/plugins/sdk-migration/removed-surfaces#removed-session-and-transcript-file-apis).                                    |
| `channel-lifecycle`, `channel-message`, `channel-reply-pipeline`, `config-runtime`, `infra-runtime` and their compatibility aliases          | September 30, 2026 | [Channel import mappings](/plugins/sdk-migration/import-paths#retained-channel-facade-mappings) and [config and infrastructure migration](/plugins/sdk-migration/how-to-migrate). System-event snapshots use `openclaw/plugin-sdk/system-event-runtime`. |
| `command-auth`, `discord`, `telegram-account`                                                                                                | October 2, 2026    | [Command and channel facade replacements](/plugins/sdk-migration/import-paths#removed-command-and-channel-facades)                                                                                                                                       |

Not every caller can change only the import path. Where a removed type or behavior
has no public replacement, adapt your code. Do not import a private host export.
Plugins that still import the session-store bridge, including `v2026.7.1-beta.5`
packages, are not supported.
