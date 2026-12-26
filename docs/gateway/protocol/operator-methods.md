---
summary: "Operator methods for commands, tools, skills, models, exec approvals, and agent delivery"
read_when:
  - Building an operator surface on top of the Gateway
  - Resolving exec approvals from a client
  - Requesting outbound delivery from an agent run
title: "Gateway protocol operator methods"
sidebarTitle: "Operator methods"
doc-schema-version: 1
---

Methods a client calls on behalf of a person: commands, tools, skills, models, exec approvals, and reply delivery.

## Operator helper methods

| Method                                                                           | Scope            | Purpose                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`commands.list`](#commands)                                                     | `operator.read`  | List an agent's commands.                                                                                                                                                            |
| [`tools.catalog`](#tools)                                                        | `operator.read`  | List every tool an agent can have.                                                                                                                                                   |
| [`tools.effective`](#tools)                                                      | `operator.read`  | Preview the tools a session would get.                                                                                                                                               |
| [`tools.invoke`](#tools)                                                         | `operator.write` | Run one tool.                                                                                                                                                                        |
| [`skills.status`](#skills)                                                       | `operator.read`  | List an agent's skills and missing requirements.                                                                                                                                     |
| [`skills.files.get`](#skills)                                                    | `operator.read`  | Read an installed skill's `SKILL.md`.                                                                                                                                                |
| [`skills.categories`, `skills.search`, `skills.detail`](#skill-registry-details) | `operator.read`  | Browse ClawHub skills.                                                                                                                                                               |
| [`skills.install`, `skills.update`](#install-and-update-skills)                  | `operator.admin` | Install, update, or configure skills.                                                                                                                                                |
| [`skills.upload.begin`, `.chunk`, `.commit`](#install-and-update-skills)         | `operator.admin` | Stage a private skill archive.                                                                                                                                                       |
| `models.authStatus`                                                              | `operator.read`  | Show provider sign-ins and usage. `refresh: true` re-reads sign-ins and refetches usage; `refreshUsage: true` waits for due usage.                                                   |
| `models.authLogout`                                                              | `operator.admin` | Remove sign-ins for the required `provider`, narrowed by `profileIds`. `revoke: true` needs one listed OAuth profile and provider support; if revocation fails, the profile is kept. |

### Commands

`commands.list` parameters:

| Parameter     | Effect                                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`     | Omit for the default agent.                                                                                                                                                                     |
| `sessionKey`  | Uses the skills pinned to that session. Without it, the list previews the caller's enabled personal and shared Library defaults.                                                                |
| `projectId`   | Without `sessionKey` only. Previews a registered project's `skills/` and `.agents/skills/` if the client can create a session there for this agent. Otherwise the agent's own list is returned. |
| `scope`       | Which surface `name` targets. `text` returns the text command without the leading `/`. `native` and the default `both` return native names when available.                                      |
| `provider`    | Affects native names and native plugin commands only.                                                                                                                                           |
| `includeArgs` | `false` omits argument metadata.                                                                                                                                                                |

Each command can include `textAliases` (exact slash aliases such as `/model` and `/m`) and
`nativeName`.

### Tools

`tools.catalog` returns tools in groups. Each has a `source` (`core` or `plugin`). Plugin
tools also have `pluginId` and `optional`. A plugin tool can appear in a built-in group such
as Memory; use `pluginId` to see which plugin provides it.

`tools.effective` requires `sessionKey` and previews the tools for that session from saved
settings. `source` is `core`, `plugin`, `channel`, or `mcp`.

- It is a preview, not proof of access. A run can offer different tools. See [Codex pre-turn verification](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn).
- For an agent's main session that has no messages yet, callers who can start it see the tools its first message would get. Any other session must already exist.
- Recent changes may not appear immediately.
- It does not connect to MCP servers. If their tools are not loaded yet, the response includes a notice: `mcp-not-yet-connected`, `mcp-not-yet-listed`, or `mcp-stale-catalog`.
- GitHub tools can appear before credentials are checked. Seeing them does not grant publish or merge rights.

`tools.invoke` follows the same policy as [`/tools/invoke`](/gateway/tools-invoke-http-api).
`name` is required. `args`, `sessionKey`, `agentId`, `confirm`, and `idempotencyKey` are
optional.

- If you send both `sessionKey` and `agentId`, they must refer to the same agent.
- Owner-only tools such as `cron`, `gateway`, and `nodes` also require `operator.admin`.
- Call configured MCP tools as `<server>__<tool>`. See [Configured MCP tools](/gateway/tools-invoke-http-api#configured-mcp-tools).
- The response contains `ok`, `toolName`, and optional `output` or `error`. A policy or approval refusal returns `ok: false`.

### Skills

`skills.status` returns eligibility, missing requirements, config checks, and install
options, without secret values. An agent-prefixed `sessionKey` selects that agent's
workspace; an `agentId` sent with it must match. Omit both to use
`agents.defaults.systemAgent.agentId`, or the only configured agent.

`skills.files.get({ agentId?, path })` returns `path`, `name`, and the full `content` of an
installed skill's `SKILL.md`. `path` is absolute, home-relative, or relative to the agent's
workspace, and must match an installed skill. Unknown agents, missing files, files outside
installed skills, and oversized files return `INVALID_REQUEST`.

### Install and update skills

`skills.install` has three modes:

| Mode              | Parameters                                                          | Effect                                                                                              |
| ----------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| ClawHub           | `{ source: "clawhub", slug, version?, force? }`                     | Installs a skill into the default agent workspace's `skills/` directory.                            |
| Upload            | `{ source: "upload", uploadId, slug, force?, sha256?, timeoutMs? }` | Installs a committed upload into `skills/<slug>`. `slug` and `force` must match the upload request. |
| Gateway installer | `{ name, installId, timeoutMs? }`                                   | Runs an install action that the skill declares, on the Gateway host.                                |

`dangerouslyForceUnsafeInstall` is deprecated and ignored. Use `security.installPolicy` to
control installs.

Uploads are disabled by default. Set `skills.install.allowUploadedArchives` to allow them.
The archive is a zip file with `SKILL.md` at its root:

1. `skills.upload.begin({ kind: "skill-archive", slug, sizeBytes, sha256?, force?, idempotencyKey? })` creates the upload.
2. `skills.upload.chunk({ uploadId, offset, dataBase64 })` appends bytes at the exact decoded offset.
3. `skills.upload.commit({ uploadId, sha256? })` checks the size and SHA-256. It does not install the skill.

`skills.update` has two modes:

- **ClawHub** updates one slug or all ClawHub skills in the default agent workspace. A skill whose files you changed is not replaced: its entry in `details.results` has `code: "force_required"`. Retry with `force: true` to overwrite your changes.
- **Config** patches `skills.entries.<skillKey>` values such as `enabled`, `apiKey`, and `env`.

### `models.list` views

`models.list` (`operator.read`) accepts an optional `view`:

| `view`                 | Returns                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| omitted or `"default"` | The models allowed by `agents.defaults.modelPolicy.allow`, including discovered models that match `provider/*`. Without an allowlist, every model. |
| `"configured"`         | A compact list for pickers. It also contains configured defaults and fallbacks, which are not always allowed as manual choices.                    |
| `"provider-config"`    | The models written in `models.providers.*.models`, regardless of allowlists. Omits endpoints, auth material, and request settings.                 |
| `"all"`                | Every model, ignoring the allowlist. Use it for diagnostics, not for normal pickers.                                                               |

Other parameters:

| Parameter              | Effect                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `sessionKey`           | Uses the session's saved agent and account. A conflicting `agentId` is rejected.                                     |
| `authProfileId`        | Previews one of the caller's own accounts for a new draft. Cannot be combined with `sessionKey`.                     |
| `provider`             | Returns one provider. An unknown ID returns `INVALID_REQUEST`; run `openclaw models list --all` to see provider IDs. |
| `refresh: true`        | Asks providers for their models before answering. Cannot be combined with `preparedOnly`.                            |
| `preparedOnly: true`   | Returns what is already known without starting discovery.                                                            |
| `includeDetails: true` | Adds input modalities and whether the endpoint is `local`.                                                           |

Row fields:

| Field                            | Meaning                                                                                                                                                                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recommended: true`              | The model is on the [recommended models list](/concepts/recommended-models). A provider's recommended rows come first. Not set in `"provider-config"`.                                                                        |
| `available`                      | `false` means known to be unavailable. Omitted when readiness is unknown.                                                                                                                                                     |
| `contextWindow`, `contextTokens` | The model's maximum and the budget in effect, when known.                                                                                                                                                                     |
| `manualSelectionAllowed`         | Sent to clients that advertise the `model-selection-policy` capability, also in `models.snapshot`. Hide `false` rows from manual choices, but keep them to describe the current model. The Gateway checks again on selection. |

Handle these results:

- `UNAVAILABLE` with `retryable: true`: the model list is not ready or just changed. Retry after `retryAfterMs`, or once startup finishes.
- `refreshFailed: true`: discovery failed, but the returned rows are still usable. `refreshFailures` names the failing `acquisition` (`"provider"` or `"native"`) and `provider` when known.
- `pendingProviders`: discovery is still running for these providers, so the list is not complete.
- An empty list without `refreshFailed` or `pendingProviders` means the provider has no models.
- `accountSelection` describes the account in use. Another person's private account is never identified.

Refetch when `chat.metadata.changed` arrives. `modelCatalogChanged: false` means the models
themselves did not change. An `agentId` limits the change to that agent.

Check `hello-ok.features.capabilities` before you use these on older Gateways:

| Capability                     | Covers                                                      |
| ------------------------------ | ----------------------------------------------------------- |
| `published-model-catalog`      | `refresh`, `preparedOnly`, `provider`, and `includeDetails` |
| `session-scoped-model-catalog` | `sessionKey`, `authProfileId`, and `accountSelection`       |

`chat.metadata` returns the same models together with commands. Send
`includeModels: false` to skip the models. That response includes a `revision`; send it as
`ifRevision` next time to receive `unchanged: true` instead of the full command list. A
session's `sessionModelRevision` changes when its model, account, or runtime changes.

For a chat composer, send `mode: "composer"` and `sessionKey` to `chat.metadata` instead.
The reply contains `currentModel` (one visible model or `null`), recording support and its
revision, whether manual choices exist, and whether discovery is pending. It does not
include the list of choices, account details, or commands. Omit `includeModels`,
`ifRevision`, and `authProfileId` for this view. As with regular chat metadata, an authorized
chat without a saved session row previews the agent default. The reply does not create or
confirm a saved conversation.

## Skill registry details

`skills.categories({})` returns `{ categories: [{ slug, label, description?, icon? }] }`
from the configured ClawHub registry. A registry without categories returns an empty list.
Check that the Gateway advertises `skills.categories` before you offer category filters.

`skills.search({ query?, category?, cursor?, limit? })` returns `{ results, nextCursor? }`.
`limit` is 1–100.

| Request                          | Results                         |
| -------------------------------- | ------------------------------- |
| No query or category             | Trending skills                 |
| Category only                    | ClawHub skills in that category |
| Text, optionally with a category | Search matches, not paginated   |

Send `nextCursor` back as `cursor` with the same filter for the next page. Rows can include
`categories`, an array of category slugs.

`skills.detail({ slug, version? })` takes the exact `installRef` from `skills.search`:

```json
{ "slug": "@example-publisher/example-skill", "version": "1.2.0" }
```

Without `version`, you get the latest release.

| Response field                                | Contents                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill`, `owner`, `latestVersion`, `metadata` | The listing and its latest release                                                                                                                |
| `registry`, `source`, `installRef`            | Where the skill comes from                                                                                                                        |
| `selectedRelease`                             | The release you asked for                                                                                                                         |
| `card`                                        | Full card text when `status` is `available`; otherwise `status: "unavailable"` and a `reason`                                                     |
| `security`                                    | `scanStatus`, `hasWarnings`, `hasScanResult`, and any scan time, summary, or VirusTotal URL                                                       |
| `requirements`                                | Setup keys and operating systems the latest release declares. Binary requirements are not included. Use `skills.status` to check your own system. |
| `downloadability`                             | `unavailable` for missing or removed releases, otherwise `unknown`, with a reason                                                                 |
| `warnings`                                    | Sections that could not be loaded                                                                                                                 |

`skills.detail` rejects external `skills-sh:` references. You can only install them.

## Exec approvals

- The Gateway broadcasts `exec.approval.requested` when a command needs approval. Clients with `operator.approvals` answer with `exec.approval.resolve`.
- For `host=node`, `exec.approval.request` must include `systemRunPlan` (`argv`, `cwd`, `rawCommand`, and session metadata). Requests without it are rejected.
- The approved plan is what runs. If `command`, `rawCommand`, `cwd`, `agentId`, or `sessionKey` changes after the plan was prepared, the Gateway rejects the run.

## Agent delivery fallback

Set `deliver=true` on an `agent` request to send the reply to a channel.
`bestEffortDeliver` decides what happens when no external destination can be resolved, for
example in webchat sessions or when several channels match:

| `bestEffortDeliver` | Result                                             |
| ------------------- | -------------------------------------------------- |
| `false` (default)   | The request fails with `INVALID_REQUEST`.          |
| `true`              | The agent runs and the reply stays in the session. |

The final result can include `result.deliveryStatus`: `sent`, `suppressed`,
`partial_failed`, or `failed`. See
[`openclaw agent --json --deliver`](/cli/agent#json-delivery-status).
