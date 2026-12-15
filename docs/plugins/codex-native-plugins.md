---
summary: "Configure native Codex plugins for Codex-mode OpenClaw agents"
title: "Native Codex plugins"
read_when:
  - You want Codex-mode OpenClaw agents to use native Codex plugins
  - You are migrating source-installed openai-curated Codex plugins
  - You are discovering or installing a Codex marketplace plugin
  - You are troubleshooting codexPlugins, app inventory, destructive actions, or plugin app diagnostics
  - You need the precedence of OpenClaw policy, native app defaults, and per-tool overrides
---

Native Codex plugin support lets a Codex-mode OpenClaw agent use Codex
app-server's own apps and plugins in the Codex thread that handles the OpenClaw
turn. Set up the base [Codex harness](/plugins/codex-harness) first.

OpenClaw turns off Codex's plugin recommendations and installation suggestions
in managed threads (`features.tool_suggest` and `features.recommended_plugins`).
Installed plugins and connected apps stay available under your policy.

## Requirements

- The agent runtime must be the native Codex harness. `codexPlugins` has no
  effect on OpenClaw-provider runs, ACP conversation bindings, or other harnesses.
- `plugins.entries.codex.enabled` and
  `plugins.entries.codex.config.codexPlugins.enabled` are `true`.
- Codex app-server reports `0.149.0` or newer. The official plugin ships
  `@openai/codex` `0.179.0` and may select a newer installed Codex. Newer
  custom, remote, and macOS desktop-owned binaries continue with a compatibility
  warning.
- The target Codex app-server can see the expected marketplace, plugin, and app
  inventory.

Migration supports only `openai-curated` plugins installed in the source Codex
home. Codex serves the same catalog to API-key and Bedrock accounts as
`openai-api-curated`; configured `openai-curated` plugins resolve from either
name. The runtime also supports marketplaces Codex already knows, such as
`openai-bundled`, `openai-primary-runtime`, `workspace-directory`, and manifests
in the current repository. Their plugins stay unavailable until an owner or
`operator.admin` installs or enables the marketplace-qualified identity.

OpenClaw excludes the `visualize@openai-bundled` skill from Codex threads. Use
the `show_widget` tool for visualizations.

New OpenAI models can require a newer Codex than your OpenClaw release bundles.
GPT-6.3 Astra needs Codex `0.177.0` or newer; see
[Newer installed Codex](/plugins/codex-harness/app-server-transport#newer-installed-codex).
With a ChatGPT/Codex login, select the **Codex** runtime for your session.
Installing Codex alone does not fix automatic routing or grant model access.

The signed-in Codex account controls app availability and workspace
restrictions. See
[Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan).

## Quickstart

The source Codex home is `~/.codex`, or `CODEX_HOME` when set. Use `--from` with
[`openclaw migrate`](/cli/migrate) to select another one.

```bash
# Preview
openclaw migrate codex --dry-run
# Preview, and require every owned app to be present, enabled, and accessible
openclaw migrate codex --dry-run --verify-plugin-apps
# Apply
openclaw migrate apply codex --yes
```

Migration installs the selected plugins and writes explicit `codexPlugins`
entries:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          codexPlugins: {
            enabled: true,
            allow_destructive_actions: true,
            plugins: {
              "google-calendar": {
                enabled: true,
                marketplaceName: "openai-curated",
                pluginName: "google-calendar",
              },
            },
          },
        },
      },
    },
  },
}
```

To add a plugin from another marketplace Codex can see, install its exact
marketplace-qualified identity:

```text
/codex plugins available
/codex plugins install security-review@company-tools
/codex plugins status security-review@company-tools
```

This writes the same kind of entry under the key `security-review@company-tools`,
with `marketplaceName: "company-tools"` and `pluginName: "security-review"`.

Codex discovers repository marketplaces from `.agents/plugins/marketplace.json`
in the conversation workspace. Other marketplaces depend on the signed-in Codex
account and administrator policy. OpenClaw does not bypass Codex source,
workspace, account, or connector-authentication requirements.

Install these plugins in Codex first, then rerun the OpenClaw install command:
remote plugins that require a Codex installation interstitial, or that do not
report whether one is required.

### Connect hosted apps

Installing a plugin does not confirm its hosted app connections. When apps still
need sign-in, OpenClaw shows up to five **Open &lt;app&gt; in ChatGPT** links.
Sign in with the same ChatGPT account and workspace used by the Codex harness. If
the browser shows a directory instead of the app, or there is no link, run
`/apps` in Codex CLI and select the app there. Native MCP server setup is separate.

An app can also request sign-in when you first use one of its tools. In the
Control UI, choose **Open link**, complete the browser step, then select **I've
completed this step** and submit so Codex retries. Opening the link alone does
not resume the tool. Clients without a link action show the URL to open manually.

For setup completed outside an active sign-in prompt, run
`/codex plugins refresh`, then `/new` or `/reset`, and inspect status in the new
conversation.

New conversations pick up `codexPlugins` changes automatically. Run `/new` or
`/reset` to refresh the current one. No gateway restart is needed to enable or
disable a plugin.

## Scheduled automations

When an authenticated owner creates an automation from a Codex turn, OpenClaw
captures the app IDs and approval limits callable on that thread, bound to the
creator's Codex profile and account. Scheduled runs use the intersection of that
capture and current policy and availability. They never gain new app IDs or a
broader destructive, open-world, or approval limit.

- **Unattended calls:** an action must be allowed without a prompt both when the
  job was created and when it runs. An action that still needs approval or
  elicitation is declined. A native `enabled: true` cannot override a captured or
  current destructive/open-world restriction.
- **Approval modes:** `"prompt"` wins if either side requires it. `"approve"`
  defers to the other side. `"auto"` combined with `"writes"` becomes `"prompt"`.
- **Access loss:** a changed account or runtime, revoked app, narrower policy, or
  unavailable inventory stops app execution and reports how to restore access.
  Model fallbacks cannot move this authority to another runtime or account.
- **`toolsAllow`:** a finite list must match the creator's captured tools. If an
  app tool name cannot be carried, the create or edit is rejected and names the
  entry. Remove the entry only if the job works without that tool.
- **Edits:** ordinary edits keep captured authority. The original owner can
  capture a new app limit by replacing `toolsAllow` from a fresh authenticated
  turn with the same session and account; without a fresh capture, that update
  fails and asks you to recreate the automation. A manager who replaces another
  owner's tool cap clears the captured authority, and the next run reports that
  app access requires reauthorization.
- **Older jobs:** jobs created before authority capture keep non-app work but
  cannot use Codex apps. Recreate or reauthorize a job that needs app access from
  a fresh authenticated owner turn.

See [Automations](/automation/cron-jobs#codex-apps-in-scheduled-automations).

## Manage plugins from chat

| Command                                             | Effect                                                                                                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/codex plugins` or `/codex plugins list`           | List configured plugins: key, on/off state, Codex name, and marketplace.                                                                                    |
| `/codex plugins available [query] [--page <n>]`     | Search Codex's marketplace catalogs without installing. Ten results per page; search text up to 100 characters. Use `--` before literal text with `--page`. |
| `/codex plugins install <plugin>@<marketplace>`     | Install the plugin if needed, then authorize it. Also turns on `codexPlugins.enabled`, not `allow_all_plugins`.                                             |
| `/codex plugins status <name>@<marketplace> [page]` | Inspect one configured plugin, five apps per page. The qualified identity is required.                                                                      |
| `/codex plugins enable <key>` / `disable <key>`     | Change OpenClaw's policy, for example `/codex plugins disable google-calendar`. Qualified identities work too.                                              |
| `/codex plugins refresh`                            | Refresh hosted app inventory for the current Codex account/runtime.                                                                                         |

Every command except `list` requires the owner or a gateway client with the
`operator.admin` scope. A model-generated recommendation does not count as
installation approval. The owner-scoped `codex_plugins` model tool is read-only:
it searches the same catalogs and can suggest an install command.

**Status** shows bundle installation, marketplace restrictions, Codex enablement,
and OpenClaw app access separately, plus the `enabled` and `callable` flags Codex
returns from `app/installed`. It does not infer a connection state or check skills
and native MCP servers. A ChatGPT app link can appear while OpenClaw app access is
disabled; opening it does not enable that access. ChatGPT workspace identity shows
as unknown when Codex does not report it. **Check status** inspects without
refreshing.

**Refresh** needs hosted-app support in the selected Codex account/runtime. It
does not install, enable, or authenticate anything, refresh marketplace catalogs,
reload native MCP servers, or change other conversations. A completed refresh does
not prove a live tool call will succeed. The **Refresh hosted apps** button runs
the same command.

OpenClaw app-access changes take effect on the next message. If a plugin reports
`auth_required`, authorize the app in Codex before starting a new conversation.
Authorization lasts until you disable the plugin or the upstream account or
workspace revokes access.

<Warning>
Only install plugins you trust. A Codex plugin can contribute skills, apps, MCP
servers, and hooks, and some hooks can take part in permission decisions.
Installation trusts the plugin's code. It is not a security review or an
isolation boundary.
</Warning>

## How native plugin setup works

| State      | Meaning                                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Installed  | Codex has the plugin bundle in the target app-server runtime.                                                    |
| Enabled    | Codex reports the plugin enabled, and OpenClaw config allows it for Codex harness turns.                         |
| Accessible | Codex confirms the plugin's apps are available for the active account and map to the configured plugin identity. |

Migration checks the source Codex account before it plans app-backed plugins:

| Source account               | Default                                 | With `--verify-plugin-apps`                                   |
| ---------------------------- | --------------------------------------- | ------------------------------------------------------------- |
| ChatGPT account              | Planned without checking app access     | Every owned app must be present, enabled, and accessible      |
| Missing or unreadable        | Skipped (`codex_account_unavailable`)   | Can still pass through the app-server's bearer or header auth |
| API key or other non-ChatGPT | Skipped (`codex_subscription_required`) | Still ineligible                                              |

## Support boundary

- Only `openai-curated` plugins already installed in the source Codex inventory
  can migrate. Plugins with unreadable details or failing apps remain skipped
  manual items.
- Migration writes `marketplaceName` and `pluginName`, not local
  `marketplacePath` cache paths. It does not import other marketplaces, cached
  bundles, hooks, or Codex config files.
- `codexPlugins.enabled` is the only global switch. There is no `plugins["*"]`
  wildcard.
- OpenClaw does not add Git or local marketplace sources. Configure them in Codex
  or make them discoverable from the bound repository.

## App inventory and ownership

OpenClaw caches plugin metadata and app inventory in memory for up to one hour.
Restarting the gateway drops the cache. Installing a plugin or running
`/codex plugins refresh` refreshes it immediately. When an app is missing or
inaccessible, OpenClaw retries at most once per minute.

A plugin app is exposed only when OpenClaw can map it to the configured plugin by
exact app id, known MCP server name, or unique stable metadata. Apps matched only
by display name stay hidden.

If an enabled plugin is not installed, OpenClaw searches for it by name and skips
it unless exactly one match exists in the configured marketplace. Plugins from
`workspace-directory` must already be installed. Missing plugins and marketplaces
stay in your saved settings, log an error, and are checked again on the next
inventory refresh; healthy plugins continue.

Inventory, authentication, or transport failures never admit app tools. Ordinary
turns continue with native apps disabled. Scheduled runs stop if their app policy
cannot be revalidated in time.

Use `/new` or `/reset` if a newly installed plugin does not appear in an existing
conversation.

## Connected account apps

Owner-operated agents can opt into every app connected to their Codex account,
without a matching plugin package:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          codexPlugins: {
            enabled: true,
            allow_all_plugins: true,
            allow_destructive_actions: "auto",
          },
        },
      },
    },
  },
}
```

Upgrading: earlier releases let Codex's own defaults expose connected account
apps when `codexPlugins` was left out of the config. OpenClaw now applies the
documented default in that case, so those apps disappear from the agent's tools
on its next turn. If your agents relied on them, add the opt-in above.

`allow_all_plugins: true` admits only apps that are accessible to the account and
that Codex confirms are enabled and callable. It does not install, authenticate,
or enable apps. Existing threads keep their app set; use `/new`, `/reset`, or a
gateway restart to pick up connected or revoked apps.

An explicitly disabled plugin overrides account-wide access to its apps. If its
app ownership cannot be established, or the inventory fails, account-wide access
is blocked. Account apps inherit the global
`codexPlugins.allow_destructive_actions` value. A per-plugin policy overrides it
for overlapping apps.

## Thread app config

OpenClaw gives each Codex thread a restrictive `config.apps` patch: `_default` is
disabled with `open_world_enabled: false`, and only apps from enabled plugins or
`allow_all_plugins` are enabled, with `open_world_enabled: true`. There is no
plugin-level open-world setting and no per-plugin list of denied tool names.
Leaving `codexPlugins` out, or setting `codexPlugins.enabled: false`, also turns
off Codex's `features.apps`, so the thread lists no connected account apps.

`destructive_enabled` follows the effective `allow_destructive_actions` value:
`true`, `"auto"`, and `"ask"` set it to `true`; `false` sets it to `false`.

If an app is missing, disabled, or not callable, OpenClaw logs a warning and
continues with the remaining tools.

## Approval decision order

For an interactive Codex turn:

1. **Admission:** OpenClaw selects the plugin and app identities allowed on the
   thread.
2. **Thread configuration:** OpenClaw overlays its app policy on the app-server's
   native configuration. Codex administrative requirements still apply.
3. **Tool enablement:** Codex decides whether the tool is callable. Approving a
   prompt cannot enable a disabled tool.
4. **Approval mode and reviewer:** Codex decides whether the call needs review,
   and whether its automatic reviewer or the user handles it.
5. **OpenClaw response:** when a plugin approval request reaches OpenClaw, it
   applies `allow_destructive_actions`.

`enabled: true` does not mean automatic approval, and `approval_mode: "approve"`
does not enable a disabled tool. OpenClaw dynamic tools, ordinary MCP forms, and
native shell permissions have their own flows; see
[Native permissions and MCP elicitations](/plugins/codex-harness/permissions).

### Which configuration owns each setting

| Setting                                                                         | Purpose                                                                                                                     |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `plugins.entries.codex.config.codexPlugins`                                     | OpenClaw's admission and plugin elicitation policy.                                                                         |
| `codexPlugins.allow_destructive_actions`                                        | Shared default for configured plugins and admitted account apps. Default `true`.                                            |
| `codexPlugins.plugins.<key>.allow_destructive_actions`                          | Override for that plugin. Omit it to inherit the shared value.                                                              |
| `codexPlugins.plugins.<key>.read_only`                                          | Limit the plugin's apps to read-only actions. Default `false`.                                                              |
| Native `apps._default`, `apps.<appId>`, and `apps.<appId>.tools`                | Codex app defaults and per-tool settings.                                                                                   |
| `plugins.entries.codex.config.appServer.approvalPolicy` and `approvalsReviewer` | General Codex approval posture and reviewer. See [Approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox). |

An explicit per-plugin `"auto"` overrides a shared `false`; `"auto"` does not mean
"inherit".

Native Codex settings belong to the app-server that runs the tools. The default
managed local server uses an agent-scoped Codex home, and a remote server uses its
own configuration. OpenClaw does not rewrite saved native settings.

### Native tool enablement

After admission, Codex evaluates an app tool in this order:

1. A disabled app blocks all its tools, including explicitly enabled ones.
2. An explicit `apps.<appId>.tools.<tool>.enabled` wins for that tool.
3. Otherwise, an explicit `apps.<appId>.default_tools_enabled` wins.
4. Otherwise, Codex checks `destructive_enabled` and `open_world_enabled` against
   the tool's annotations. Each falls back from the app to `apps._default`, then
   to `true`. Missing annotations count as destructive/open-world.

An exact tool-name entry wins over a tool-title entry, and Codex does not merge
the two. Omit `enabled` to inherit; TOML has no `null` value. For example, with
`destructive_enabled: false`, an explicit `enabled: true` still makes that one
destructive tool eligible. It does not enable an unadmitted app or widen scheduled
authority.

### Native approval mode

Codex uses the first applicable approval mode:

1. Managed per-tool approval requirement.
2. The selected tool entry's `approval_mode`.
3. `apps.<appId>.links.<linkId>.default_tools_approval_mode` for the connected
   account used by the call.
4. `apps.<appId>.default_tools_approval_mode`.
5. `apps._default.default_tools_approval_mode`.
6. `"auto"`.

| Native mode | Approval requirement                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"approve"` | No tool approval request. Other access and execution restrictions still apply.                                                                            |
| `"prompt"`  | Requires approval, including for read-only tools.                                                                                                         |
| `"writes"`  | Requires approval unless the tool declares itself read-only.                                                                                              |
| `"auto"`    | Destructive tools require approval; otherwise read-only tools do not. Other tools require approval when destructive/open-world hints are true or missing. |

Codex picks the reviewer separately: connected account, then app, then
`apps._default.approvals_reviewer`, then thread. Administrative requirements can
restrict the choice or force automatic review.

Unless OpenClaw policy is `"ask"`, admitted apps keep their native approval mode
and reviewer, including in resumed threads and `/btw` side questions. Native
`"prompt"` with the `"auto_review"` reviewer stays in Codex's automatic review.

On turns with native plugin apps, plugin approval requests reach OpenClaw even
when `appServer.approvalPolicy` is `"never"`. This does not enable shell approvals.

## Destructive action policy

| `allow_destructive_actions` | Behavior                                                                                                                                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (default)            | Auto-accepts approval requests with a safe schema, such as a boolean approve field.                                                                                                                                                                         |
| `false`                     | Sets native `destructive_enabled: false`. Explicit native tool exceptions still apply. Approval requests for eligible hosted app tools, including reads, go through OpenClaw consent. Requests from plugin-provided MCP servers are declined automatically. |
| `"auto"`                    | Destructive actions are eligible. Approval requests become OpenClaw plugin approvals.                                                                                                                                                                       |
| `"ask"`                     | Like `"auto"`, but replaces saved approval settings for non-read-only tools with native `"auto"` and a human reviewer for the thread, and offers only one-shot approval or denial. Saved native settings do not change. Reads do not always prompt.         |

Requests with a missing or ambiguous plugin identity, a missing or mismatched turn
id, or an unsafe schema are declined under every value.

Set `read_only: true` on a plugin entry to limit its connected apps to actions
that both `app/read` and the hosted MCP server mark read-only. Missing or
inconsistent metadata leaves the tool disabled. If several enabled plugins own the
same app, one read-only restriction is enough. Separate MCP servers use their own
`mcp_servers` configuration.

Apps outside the admitted policy stay disabled even if native Codex settings
enable them. Active legacy managed app settings prevent app admission; move them
to a supported user or project configuration layer.

### Approval examples

These assume an admitted, authenticated app, no managed requirement, and a human
reviewer. The read tools declare `readOnlyHint: true` and `destructiveHint: false`.

| Configuration                                                                                | Result on an ordinary turn                                                                      |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| OpenClaw shared `false`, per-plugin `"auto"`                                                 | Destructive tools are eligible; approval requests ask for consent.                              |
| OpenClaw `"auto"` or `false`, native app default `"prompt"`, read tool                       | The read asks for consent. Allow once permits the call; Deny blocks it.                         |
| OpenClaw `"auto"`, native read-tool `approval_mode: "prompt"`                                | Same: the read asks for consent.                                                                |
| OpenClaw `false`, destructive tool explicitly `enabled: true` and `approval_mode: "approve"` | The tool runs without an approval request. `false` is not a hard ceiling for this native setup. |
| OpenClaw `"ask"`, saved non-read-only tool approval `"approve"`                              | Native `"auto"` replaces the saved approval; calls that need approval use one-shot consent.     |

With the `"auto_review"` reviewer instead of `"user"`, Codex reviews automatically
and shows no OpenClaw prompt.

Codex's remembered approval writes `approval_mode: "approve"`, not
`enabled: true`. Allow once saves neither. Check both when explaining why a tool
ran or why no prompt appeared.

## Troubleshooting

| Code                                              | Meaning                                                                       | Fix                                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `auth_required`                                   | An app still needs authentication. Migration writes the entry disabled.       | Reauthorize the app in Codex, then enable the plugin in OpenClaw.                                                      |
| `app_inaccessible`, `app_disabled`, `app_missing` | `--verify-plugin-apps` found an owned app missing, disabled, or inaccessible. | Reauthorize or enable the app in Codex, then rerun migration with `--verify-plugin-apps`.                              |
| `app_inventory_unavailable`                       | Strict verification could not refresh the source Codex app inventory.         | Fix source Codex app-server access, or retry without `--verify-plugin-apps`.                                           |
| `codex_subscription_required`                     | The source uses an API key or other non-ChatGPT account.                      | Log in to the Codex app with subscription auth, then rerun migration.                                                  |
| `codex_account_unavailable`                       | The source account was missing or `account/read` failed.                      | Restore source account access, or use `--verify-plugin-apps` when authenticated app inventory can prove access.        |
| `marketplace_missing`, `plugin_missing`           | OpenClaw couldn't find the configured plugin in its marketplace.              | Verify the exact plugin name and marketplace in Codex.                                                                 |
| `plugin_search_failed`                            | Codex couldn't complete the search or returned ambiguous results.             | Check that Codex supports `plugin/search` and that the identity names one plugin.                                      |
| `plugin_detail_unavailable`                       | OpenClaw could not read the plugin's ownership details. Its apps stay hidden. | Inspect the app-server's `plugin/installed` and `plugin/read` responses for the exact marketplace and plugin identity. |
| `plugin_disabled`                                 | The plugin is installed but disabled in Codex.                                | Enable it in Codex, or have the owner install and authorize it again.                                                  |
| `plugin_activation_failed`                        | Plugin activation did not complete.                                           | Use the attached diagnostic to check marketplace, auth, refresh, or workspace readiness.                               |
| `app_inventory_missing`, `app_inventory_stale`    | App readiness came from an empty or stale cache.                              | Wait for the automatic refresh. Plugin apps stay excluded until then.                                                  |
| `app_ownership_ambiguous`                         | Inventory matched the app only by display name.                               | The app stays hidden until a later refresh proves ownership.                                                           |

**Workspace plugin is installed but not visible:** confirm `plugin/installed`
reports the exact configured ID as installed and enabled, `app/installed` returns
every owned app for the same account, and `app/read` returns its metadata. Repair
revoked auth, disabled plugins, or workspace restrictions in Codex. Then run
`/codex plugins refresh`, followed by `/new` or `/reset`.

**Config changed but the agent cannot see the plugin:** run
`/codex plugins list` to confirm the configured state, then `/new` or `/reset`.

**Destructive action is declined:** check the global and per-plugin
`allow_destructive_actions` values. Unsafe schemas and ambiguous plugin identity
are always rejected.

## Related

- [Codex harness](/plugins/codex-harness)
- [Codex plugin config fields](/plugins/codex-harness/config-fields)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
- [Configuration reference](/gateway/config-extensions#codex-harness-plugin-config)
- [Migrate CLI](/cli/migrate)
