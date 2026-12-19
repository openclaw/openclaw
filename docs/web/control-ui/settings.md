---
summary: "Identity, appearance, plugins, updates, MCP, activity, and meetings"
read_when:
  - Changing appearance, language, or accent color
  - Managing plugins, MCP servers, or updates
  - Editing your profile or importing assistant memory
title: "Settings"
sidebarTitle: "Settings"
---

Everything under Settings, plus the settings-owned pages the sidebar links to.

**Back to app**, beside the **Settings** title, or Escape returns to your previous workspace page and filters; in **Search settings**, Escape first clears the search.

## Search settings

**Search settings** finds pages and configuration fields. For example, search **Typography**, **font**, or **Chat prose** to jump to the Appearance font controls.

- Filter by authored schema tags with `tag:<name>`, for example `Log tag:storage File`. Multiple tags must all match. Tags are not shown as field badges.
- Matching ignores case and Unicode composition, as in other OpenClaw pickers. Filtering never changes permissions or selections.
- Page names are searchable at once. **Loading…** means field search is still loading; if it fails, choose **Retry**.

## Saving changes

Form edits save automatically. Typing in a field does not reformat the full configuration; **Advanced → Raw** shows the current draft, and Raw edits save only when you select **Save**.

| Situation                                                   | What happens                                                                                                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway rejects a setting                                   | **Couldn’t apply settings. Review your changes.** keeps your draft, shows the reason, and offers **Retry** and **Discard changes**. Discard removes all unsaved edits and reloads saved settings. |
| Save outcome unknown                                        | The draft is kept and unrelated writes pause until a refresh confirms the saved revision, or you retry or discard. Plugin credential fields offer **Reload** to check without resubmitting.       |
| Another writer changed the same values                      | Your draft is kept and a conflict is reported.                                                                                                                                                    |
| Connection changes while edits are pending                  | Autosave pauses. **Save** keeps the edits; **Reload Config** discards them. An offline reload keeps the draft.                                                                                    |
| You switch Gateways during an unsettled save                | The pending change stays bound to its original Gateway. Reconnect there to retry, or discard it before editing the new Gateway.                                                                   |
| You reload or close the tab with unsaved or in-flight edits | The browser asks for confirmation. Cancel keeps the draft.                                                                                                                                        |
| Advanced settings reconnects with a loaded schema           | The form stays visible but read-only until the schema refreshes. The first load shows **Loading schema…**.                                                                                        |

Clearing a text field is an edit: settings that accept an empty string keep that value. In Memory's **Settings** tab, unfinished number text such as `1e` restores the last accepted value when you leave the field.

Form controls:

- Choice fields that accept `null` show it as an option, distinct from clearing the setting or choosing its default. Rejected choices, such as a duplicate in a unique list, keep the previous selection.
- Step buttons on an empty integer field without a default start at the permitted endpoint (a minimum of 1 starts at 1).
- Incomplete array-row edits stay with their row. Removing a row with the keyboard moves focus to the next row, the previous row, or the add button.

**Channels** save only when you select **Save**, because a half-typed bot token could restart the channel. The dialog footer shows **Unsaved changes** with **Discard** and **Save**. Closing the dialog keeps the edits unsaved; the list marks each edited channel until you save or discard, and **Run setup** asks you to resolve them first. If a field changed elsewhere, Save writes nothing and offers **Reload** (take the newer value) or **Overwrite** (keep yours). After a dropped connection, the dialog reports whether the save landed.

## Models and accounts

Choosing **Set up a model** from a chat or new session opens **Models** for that agent.

**Add account** saves a provider sign-in or API key for an agent, using the credential-only methods declared by installed provider plugins. Saving does not select or activate a model. If model restrictions hide every model of that provider, saving adds `<provider>/*` so its models appear in the picker. **Models → Add account → On this Gateway** finds existing connections or opens [setup and explicit model activation](/start/onboarding).

**Accounts** lists saved access. Keys from config or the environment are managed at their source. Administrators see each account's saved subscription plan beside its name, including plans newer than their OpenClaw version; accounts without a saved plan show no label.

| Action                      | Effect                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Sign out**                | Removes the saved sign-in.                                                                                |
| **Sign out on this device** | Removes the sign-in from this Gateway only; the provider grant and other devices keep working.            |
| **Disconnect account**      | Asks the provider to revoke the grant, then removes the sign-in. If the provider refuses, it stays saved. |
| Remove provider             | Removes its saved accounts and may stop active replies. The confirmation lists affected agents.           |

The last two actions appear only when the provider plugin supports them; the plugin may rename them and link to the provider's connected-apps page.

When a sign-in expires or a provider permanently rejects an account, **Notifications** shows one alert per account. It opens **Profile** for your personal default, **Models** for shared accounts (administrators), or the provider's settings for keys managed elsewhere. Dismiss hides it in this browser only; a new failure after a successful connection can alert again. Automatic renewals and temporary errors stay quiet. Other account alerts offer **Sign in**, **Update API key**, or **Review account** in **Models**.

### Model pickers

- Menus with more than eight choices include search by model name or `provider/model` reference. **Custom model…** accepts a reference where supported.
- Open option rows show the available authentication methods. A single subscription or explicitly selected account shows its email.
- Thinking choices follow the primary model's reported reasoning levels. Speed choices follow its reported capabilities, with **Ultrafast** separate from **On**. **Auto** is a timed fast-mode preference, not inheritance. **Off** is an explicit speed preference.
- A saved preference that the model no longer supports stays visible but cannot be selected again. Choose another value or **Default**.

### Model rows

**Models** sets global defaults for every agent. **Settings → Agents → Overview → Model selection** uses the same **Model**, **Effort**, and **Speed** rows for one agent. **Inherit default** removes the override; picking the shared value pins it.

Expand **More settings** for these rows:

| Row                    | Notes                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fallback model         | The picker changes the first fallback. **Edit fallback chain** opens the ordered list. **No fallback model** saves an empty chain. An agent with its own primary model and no fallbacks uses none.                                                            |
| Subagent model         | Sets `agents.defaults.subagents.model` for subagents and agent-started sessions. **Not set** keeps the parent session's model (or the other agent's own model). A model named in the request wins. See [sub-agent defaults](/tools/subagents/tool-reference). |
| Utility model          | **Auto** shows the recommended small model for the primary model. Per agent: **Inherit default**, **Disabled for this agent** (empty primary), or a model. The list links each agent override.                                                                |
| Utility fallback model | Same as Fallback model, for the utility model. Agent utility fallbacks are kept for every utility choice.                                                                                                                                                     |
| Decision model         | Global or per-agent decision model.                                                                                                                                                                                                                           |

### First-run Models

A Gateway without a model opens `/settings/model-providers?firstRun=1`. Models found on the Gateway computer, such as on-device models or saved sign-ins, appear above **Connect a provider**; nothing runs until you choose one. **Find local models** checks Ollama, LM Studio, and llama.cpp servers. A newly activated model opens guided setup; a configured one offers **Check model**, then **Continue setup**.

Reloading the browser resumes an unfinished provider wizard on the same running Gateway. **Cancel** releases it. If the Gateway restarted, **Check again** refreshes setup without a new provider attempt. A rejected text reply returns focus to that field with your draft kept and secrets masked; channel setup does the same.

## Environment identity

When you run several Gateways, set `gateway.controlUi.environment` to distinguish their tabs:

```json5
{
  gateway: {
    controlUi: {
      environment: { label: "edge", color: "amber" },
    },
  },
}
```

| Key     | Type   | Notes                                                                          |
| ------- | ------ | ------------------------------------------------------------------------------ |
| `label` | string | Trimmed, 1–24 characters.                                                      |
| `color` | enum   | `teal`, `amber`, `purple`, `coral`, `pink`, `blue`, `green`, `red`, or `gray`. |

The environment adds a 2 px top stripe, an avatar ring, label pills, a browser-title suffix, and a matching favicon. Label and color are visible before sign-in. Leave `environment` unset for the standard look.

## Appearance preferences

Personal Appearance preferences work without Gateway-wide read access. Session observer and session-source settings need Gateway read access.

| Preference                                | Stored in                                                       |
| ----------------------------------------- | --------------------------------------------------------------- |
| Theme, theme mode, accent, fonts          | Your authenticated Gateway profile, with a browser-local mirror |
| Language, chat display                    | Gateway config                                                  |
| Text size, Lobster visits, Lobster sounds | This browser                                                    |
| Open links outside OpenClaw               | This browser, per Gateway                                       |

Without an authenticated profile, theme, mode, and accent sync through Gateway config. A read-only connection applies changes only in that browser. Offline changes are queued until a connection can write them. See [Configuration reference](/gateway/configuration-reference#ui).

Open pages for the same Gateway share display preferences live, including sidebar width, rail shortcuts, and pinned agents. Collapsing the sidebar stays per tab.

Text size applies to chat text and keeps inputs at least 16px so mobile Safari does not zoom. Modal dialogs honor reduced motion. Lobster toggles and the Lobsterdex are described in [The Lobster](/web/lobster).

## Browser tab icon

**Settings → Appearance → Browser tab icon** offers:

- **Default**: theme and environment icon.
- **Agent avatar**: the selected agent's avatar, with **Favicon shape** set to **Square**, **Rounded square**, or **Circle**. Falls back to Default when unavailable.
- **Lobsterdex**: a lobster already unlocked in this browser. Unlocks are browser-local; elsewhere the icon shows Default until that lobster is unlocked.

Activity and attention dots appear in every mode. **Icon previews** shows the browser tab and Apple Home Screen icon; the Control UI generates a matching Apple touch icon locally. The **Android** previews are examples and do not change the manifest. Existing shortcuts may keep their old icon until recreated.

The choice is saved to your profile, or to the browser without one, and affects only your tabs. To change an agent's image for everyone, use **Agent settings → Overview → Identity**.

## Community invitation

The **Community** card at the bottom of the sidebar links to Discord. It stays hidden during setup and the first visit. If you dismissed an earlier invitation, you may see this one. **Dismiss and don't show again** hides this invitation in that browser.

To hide it for everyone using a Control UI deployment, run on the Gateway serving the UI:

```bash
openclaw config set gateway.controlUi.communityInvite false
```

Reload or reconnect to apply. Setting `true` shows the card again only in browsers that have not dismissed it.

## Personal identity

Authenticated people have a durable Gateway profile with a display name, avatar, linked emails, and optional verified GitHub identity. Edit it in **Settings → Profile → Identity**. It follows you across browsers; clearing site data does not delete it.

- **Your access** shows your permissions. Request more through **Admin access**; an admin approves the device.
- **Personal instructions** stores your preferences in your personal `USER.md`, separate from the shared workspace file.
- **Linked emails** shows addresses, not trusted-proxy subjects. Set a **Display name** to replace the generic label.
- On a single-user Gateway, unidentified operators share one owner profile. Its name defaults to the host account's full name, or **Owner**. With `gateway.roles` configured, only token/password connections get it. On macOS, the owner avatar defaults to the host account picture; restart the Gateway to pick up a changed picture.
- Profile photos load through authenticated Gateway routes. Profiles without an image show initials.
- A session writer can set **Symbol & Color** on sessions they own.
- For Discord linking, Profile preselects an already-linked account, otherwise an available one.

### Saved accounts

**Settings → Profile → Saved accounts** manages your personal model accounts, the same ones as `openclaw models accounts login` (not the machine-local credentials of `models auth`). Sign-in needs a verified Gateway identity and `operator.write`. Shared tokens and device pairing alone do not identify people. **Use for new sessions** sets your default; **Use shared default** clears it. Existing sessions keep their account. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

### GitHub

Sign-in through Cloudflare Access or Tailscale Serve with GitHub fills the read-only **GitHub account** row. **Git co-author credit** is on by default for verified accounts and controls future commits from shared sessions. See [User model](/concepts/user-model#gateway-profile-and-github-credit).

**Settings → Profile → GitHub accounts** shows **My GitHub**, the **Shared agent account**, and each agent's account with its source and verification status. An agent's account serves its commands, dashboard data, and **Publish PR** unless you choose My GitHub. People connect only their own account; administrators manage the shared and per-agent accounts. Personal credentials back explicit **Publish PR** actions only, not agent shell commands. **Agent settings → Tools → GitHub account** shows the same facts read-only. See [GitHub connections](/concepts/user-model#github-connections).

### Agent identity and files

Set an agent's name, emoji, and avatar under **Agent settings → Overview → Identity**; all clients share it. Agents without one get a generated face derived from the agent ID.

In **Agent settings → Files**, unsaved edits stay with their agent while you switch tabs or agents. **Add file** creates a missing optional workspace document. If the file changed elsewhere, saving reports a conflict: **Reload** takes the workspace file, **Overwrite** saves your draft. Drafts live only in the open page, so save before reloading or changing Gateways.

In **Agent settings → Tools**, expand a group to browse its tools. **Tool preview** shows details for the current session; **Link to this tool** opens them from a URL without changing access.

<a id="gateway-host-status" />

## Gateway connection

**Settings → Gateway** uses one **Gateway secret** field for the configured token or password. In token mode, the secret is kept in session storage for that tab and Gateway; passwords stay in memory only.

A healthy connection shows **Connected**. Editing the URL or secret shows **Apply and reconnect** and **Discard changes**, including while a connection is stuck retrying. A disconnected Gateway offers **Connect** or **Retry connection**. **Connection details** shows authentication and heartbeat information.

The **Session** section saves the **Default session** for this Gateway in this browser, independently of connection edits.

| Card                 | Shows                                                                                                                        | Requires        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **This computer**    | Gateway machine, LAN address, OS, runtime, uptime, CPU load, memory, and space per mounted disk. Refreshes every 10 seconds. | `operator.read` |
| **Connection**       | Average ping and p50/p95/p99 round-trip times over the last 100 samples, every 10 seconds.                                   | `operator.read` |
| **Gateway activity** | Process CPU, memory (RSS and heap), and event-loop delay, up to 100 snapshots.                                               | `operator.read` |

- Disk paths appear only for `operator.admin`; read-only connections see state-volume totals without per-disk meters. `/boot/efi` and `/efi` are omitted.
- Machine name and CPU details are read when the Gateway starts; restart to refresh them.
- Ping times a `last-heartbeat` request over the WebSocket. It is not ICMP or model latency. Reconnecting or switching Gateways resets the readings.
- Unavailable diagnostics show as unavailable; the connection can still be healthy. Hidden tabs pause polling.

## Language support

The Control UI picks a language from your browser locale. Override it in **Settings → Appearance → Language**.

- Supported locales: `en`, `ar`, `ca`, `de`, `es`, `fa`, `fr`, `hi`, `id`, `it`, `ja-JP`, `ko`, `nl`, `pl`, `pt-BR`, `ru`, `sl`, `sv`, `th`, `tr`, `uk`, `vi`, `zh-CN`, `zh-TW`
- Non-English translations are lazy-loaded in the browser.
- The selected locale is saved in browser storage and reused on future visits. When you create an agent, its saved greeting and first role question use the language selected at creation. Changing the language does not translate existing messages.
- Missing translation keys fall back to English. Slovenian (`sl`) uses English until its first post-merge locale refresh completes.

Docs translations are generated for the same non-English locale set except Catalan and Slovenian, including Swedish (`sv`) once its first translation refresh completes. The custom docs website supports these locales, including Thai (`th`) and Persian (`fa`).

## Appearance themes

Built-in themes:

| Theme      | Character                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------- |
| Claw       | Default. Instrument Sans.                                                                 |
| Knot       | Geist.                                                                                    |
| Dash       | DM Sans with Fraunces chat prose.                                                         |
| Absolutely | Space Grotesk with Lora chat prose.                                                       |
| Tide       | IBM Plex Sans.                                                                            |
| Beacon     | WCAG AAA (7:1) contrast with Atkinson Hyperlegible Next, for low vision and bright light. |
| Phosphor   | Green-on-glass, JetBrains Mono throughout.                                                |
| CRT        | White-on-black console, JetBrains Mono, squared corners.                                  |
| Manuscript | Light-first parchment and ink with lapis accent, Lora throughout.                         |
| Rosé       | DM Sans.                                                                                  |
| Miami      | Space Grotesk.                                                                            |

Plugin themes, personal themes, and one browser-local tweakcn import appear alongside them. You can also ask the agent to list, choose, or design a theme with the [`theme` tool](/tools/theme#create-and-apply-a-personal-theme). Personal themes save to your profile; tweakcn imports stay in the browser.

To import from tweakcn, open the [tweakcn editor](https://tweakcn.com/editor/theme), choose **Share**, and paste the link into Appearance. Theme URLs, raw IDs, and names such as `amethyst-haze` also work. Clearing an active import switches back to Claw.

Selecting a different theme resets font and accent overrides to that theme's defaults. Reloading, syncing, or switching light/dark mode keeps your customizations. A theme with one color mode uses it even when the preference is System.

Themes can replace the lobster mascot, add composer visitors and avatar hats (`fedora`, `crown`, `santa`, `party`, `pumpkin`), and hide **Lobsterdex** without losing your collection. Theme stylesheets can set `--chat-composer-corner-shape` (default `superellipse(1.5)`; `round` in WebKit). Plugin themes can ship [declared artwork](/plugins/manifest/surfaces#themes).

### Background

In **Appearance → Background**, choose **None** (default), **Theme artwork**, or **Custom image**, and toggle **New session page** and **Sessions** independently. Without a profile, these choices stay in the browser for that Gateway.

- Custom images: static JPEG, PNG, or WebP up to 8 MiB and 25 megapixels. The Gateway resizes to 2560 px on the longest side, strips metadata, and stores a JPEG of at most 2 MiB. You keep one image; **Replace image** and **Remove image** manage it. Uploading needs a profile with write access.
- **Faded** (default) or **Full bleed** set coverage; **Image visibility** sets strength. Text contrast is protected in both.
- Increased contrast and forced colors hide decorative images; reduced transparency hides custom artwork.

### Accent and typography

**Accent color** overrides the theme accent. For an authenticated profile, precedence is `ui.accent` (profile), `ui.prefs.accent` (Gateway), `ui.seamColor` (operator), then the theme default. Choosing a theme stores `"theme"`, which uses the theme palette. **Restore default** clears only your profile value. Before downgrading to a Gateway whose `ui.prefs.accent` accepts only hex colors, replace a `"theme"` value with `#RRGGBB`.

**Typography** sets an **Interface** face and a **Chat prose** face. **Theme default** restores the theme fonts; **System** uses the system sans-serif stack. Code stays monospace. Without a profile, fonts stay in the browser and are never written to `openclaw.json`.

### Rail shortcuts

Personal rail shortcuts start with **Automations**, **Customize**, and **Usage**. Drag sessions, pages, plugins, or people into the rail. The order syncs through `ui.railShortcuts` for a writable profile, or the browser-local `railShortcuts` field otherwise. The Sessions owner filter defaults to **All owners** (**Involving me** for guests). See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

## Opening links

**Settings → Appearance → Chat → Open links outside OpenClaw** (off by default) opens web links in the browser or system default browser instead of built-in readers. It is stored per Gateway in the current browser or app webview. Context-menu choices still work.

## Session sources

**Settings → Appearance → Session sources**, or **Filter & sort → Session sources…** in the sidebar, controls discovery of external coding sessions on the Gateway and eligible paired computers. Settings apply to everyone on the Gateway, save automatically, and need a Gateway restart.

| Source      | Plugin    | Preference                 | Fresh-install default |
| ----------- | --------- | -------------------------- | --------------------- |
| Claude Code | Anthropic | `sessionCatalog.enabled`   | Off                   |
| Codex       | Codex     | `sessionCatalog.enabled`   | Off                   |
| OpenCode    | OpenCode  | `sessionCatalog.enabled`   | On                    |
| Pi          | ACPX      | `piSessionCatalog.enabled` | On                    |

Only sources with an installed plugin appear; the plugin must be enabled for discovery to run. **Manage plugins** opens installation controls. **Hide from sidebar** in a catalog menu is a separate browser-only choice.

## Manage plugins

| Route                           | Page                                    |
| ------------------------------- | --------------------------------------- |
| `/plugins`                      | Catalog hub                             |
| `/plugins/<catalog-id>`         | Catalog plugin overview                 |
| `/settings/plugins`             | Installed inventory                     |
| `/settings/plugins/<plugin-id>` | Installed plugin overview               |
| `/skills`                       | Per-agent skills (**Skills** tab)       |
| `/skills/workshop`              | [Skill Workshop](/tools/skill-workshop) |

Routes are relative to the Control UI base path (for example `/openclaw/settings/plugins`).

A plugin overview shows its description, publisher, skills, tools, MCP servers, README, and release metadata. Select a skill to read its `SKILL.md`, or an MCP server to see its endpoint, transport, authentication, and permissions. Security audits link to ClawHub.

| Plugin state        | Actions                                                    |
| ------------------- | ---------------------------------------------------------- |
| Not installed       | **Install**                                                |
| Installed, disabled | **Enable**, **Ask OpenClaw**, **Uninstall**, **Settings**  |
| Installed, enabled  | **Ask OpenClaw**, **Disable**, **Uninstall**, **Settings** |
| Bundled             | **Enable** or **Disable** only                             |

- **Install** accepts the plugin's declared capabilities without changing your hook and model permissions. Install-policy warnings still need acknowledgment. Ready plugins become enabled; missing required configuration keeps them disabled.
- **Settings** opens plugin configuration and **Permissions**. Existing `#configuration` links still work.
- Catalog shelves follow ClawHub's curated order, then official, then community plugins by downloads. Search queries [ClawHub](https://clawhub.ai/plugins). **Needs setup** means installed but missing configuration.
- Install, enable, disable, and remove apply without a Gateway restart. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
- Plugins with OAuth-backed MCP servers show **Sign in** under **Accounts** until an administrator signs in. `openclaw mcp login <name>` covers only servers under `mcp.servers`.

Reading the catalog and searching need `operator.read`. Installing, enabling, disabling, removing, and changing MCP servers need `operator.admin`.

**Skills** shows skill status, toggles, API key entry, and ClawHub skill search for the selected agent. **Skill workshop** lists learned skills with **Undo**; **Learn from past conversations** starts a session that reviews history.

### Plugin credentials

Plugin-declared credential fields use masked entry with an optional signup link. Leaving the field empty keeps the stored credential. Administrators can choose **Show API key** to reveal the stored literal, and can edit a secret reference: source (`env`, `file`, `exec`, or `store`), provider alias, and identifier. References and environment values are never resolved or revealed. Environment fallbacks are inspect-only. Saving a reference does not rotate the secret or test the provider.

Use [`openclaw plugins`](/cli/plugins) for npm, git, or local-path sources, updates, and advanced configuration.

## Updates

**Settings → Updates** (`/settings/updates`) shows the installed version, update policy, and current or last run. **Update Gateway…** shows the target and restart impact; **Update and restart** starts it. With no known target, it may reinstall the current version.

- Notices in **Notifications** appear for the `stable` and `beta` channels. The `dev` channel can still update manually.
- For `dev` git updates, the view shows installed → target short SHAs and **Compare on GitHub** when upstream is GitHub.
- The run view lists phases, step output, elapsed time, and verification of service, version, plugins, channels, and inference. It shows **Restart scheduled · the Gateway is still running**, then **Gateway restarting…**, and resumes the same run after reconnecting.
- If an update fails, the report shows where it stopped and what OpenClaw could verify about recovery. Warnings appear separately. Open **Step details** for diagnostic output, or select **Show details** in the update history.
- Every run keeps a report. Failed runs offer **Check status**, **Retry update**, and Triage actions. **Notifications → System → View update details** reopens a report.

In the Mac app, **This Mac → Check for Updates…** updates the app; the signed app with a local Gateway uses **Update Mac app + Gateway**. See [Updating](/install/updating) and [Run history and reports](/cli/update#run-history-and-reports).

## Apps and extensions

**Apps** (`/apps`, also **Get the apps** in the agent menu) links every companion: the [iOS](/platforms/ios) and [Android](/platforms/android) apps with their Apple Watch and Wear OS companions, the [macOS](/platforms/macos), [Windows](/platforms/windows), and [Linux](/platforms/linux) desktop apps, the [Chrome extension](/tools/chrome-extension), the Plugins hub with [ClawHub](https://clawhub.ai), Discord, and docs. Plugin apps appear in the sidebar **Pages** view instead.

## Settings

The Settings sidebar holds the title, agent picker, **Search settings**, and **Ask OpenClaw** above **Preferences**. Shift-Command-Comma (Apple) or Ctrl-Shift-Comma opens Settings.

In **Ask OpenClaw**, send `explain error:` followed by the error text to get an explanation and one next step without calling a model. If the panel can't start, use the [terminal command](/cli/openclaw#explain-an-error-without-a-model).

**Settings → Team → Roles** manages [named operator roles](/gateway/operator-scopes#named-operator-roles) for `operator.admin`. Each role shows its people, GitHub mappings, and permissions for own sessions, invited sessions, sandboxing, agents, tools, and the Gateway. Tools allowed beyond the participant defaults are marked **Added** and can be removed. Edits save only on **Save**; concurrent changes trigger **Reload**. **New role**, **Duplicate**, **Assign people**, and **Delete** (moves people first) are available; the default role cannot be deleted. If a duplicate is created but assigning it fails, the dialog retries only the assignment. People whose role changes reconnect. Besides **Make permanent…** in a session's People section, which moves a participant's session-allowed tools into their role (or an assigned copy) and removes those session grants, this is the only place to change an existing person's role.

The footer shows **Suspending…** and **Suspended** while the Gateway suspends, and **Offline** on unexplained disconnects. Navigation chrome, the rail, and the agent menu are covered in [Sessions and sidebar](/web/control-ui/sessions-and-sidebar).

Pending approvals add to the **Notifications** badge. Command approvals show **Runs on** with **This computer** or the paired device name. **Approval requested by session** names the requesting session.

### Native embed mode

Native hosts can inject `window.__OPENCLAW_NATIVE_EMBED__ = { platform: "ios", formFactor: "phone" }` at document start to show Settings without Dashboard chrome. Platforms: `ios`, `macos`, `android`. Form factors: `phone`, `pad`, `desktop`. Embedded routes get a Back button and title; direct links fall back to the nearest settings parent. Gateway scopes still decide which settings appear.

A native chat window can host one conversation:

```js
window.__OPENCLAW_NATIVE_EMBED__ = {
  platform: "macos",
  formFactor: "desktop",
  surface: "conversation",
};
window.__OPENCLAW_NATIVE_CONVERSATION__ = { contract: 1 };
```

| Part         | Contract                                                                                                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host handler | `window.webkit.messageHandlers.openclawConversation.postMessage`, replying `{ ok: true }` or `{ ok: false, error }`.                                                                                                          |
| Readiness    | The web publishes `__OPENCLAW_NATIVE_CONVERSATION_DOCUMENT__ = { contract: 1, documentId }` before `ready`. Verify the document ID and clear it on navigation, reload, or termination.                                        |
| Commands     | Window event `openclaw:native-conversation-command` with `detail: { contract: 1, documentId, requestId, type, payload }`. Types: `navigate { agentId, sessionKey }`, `presentation { visible, active }`, `focus-composer {}`. |
| Results      | One `command-result` per request. Errors: `stale-document`, `unsupported`, `navigate-timeout`, `navigate-rejected`. Navigation settles within 15 seconds.                                                                     |
| Web → host   | `state` (revision, agent/session, title, run activity, connection), `route-changed`, and `open-dashboard { path, search? }`.                                                                                                  |

`visible` controls presentation; `active` gates composer focus only. Wire types live in `ui/src/app/native-conversation-bridge.ts`.

### Side panel keyboard shortcuts

The side panel **+** menu and the shortcut overview (⌘/ or Ctrl+/) list these. A shortcut opens, activates, or closes its panel in the active chat pane. Terminal, Browser, Desktop, and Discussion need their capabilities; Dashboard needs a session board.

| Panel      | macOS | Windows / Linux  |
| ---------- | ----- | ---------------- |
| Terminal   | ⌃\`   | Ctrl+\`          |
| Browser    | ⌘⌥⇧U  | Ctrl+Alt+Shift+U |
| Files      | ⌘⇧B   | Ctrl+Shift+B     |
| Side chat  | ⌘⇧S   | Ctrl+Shift+S     |
| Desktop    | ⌘⌥⇧D  | Ctrl+Alt+Shift+D |
| Discussion | ⌘⌥⇧J  | Ctrl+Alt+Shift+J |
| Dashboard  | ⌘⌥⇧G  | Ctrl+Alt+Shift+G |
| Review     | ⌘⌥⇧E  | Ctrl+Alt+Shift+E |

Ctrl+Alt chords need the matching ASCII letter so AltGr text still works.

<a id="this-mac-macos-app" />

### This device (macOS and iOS apps)

In the [macOS app](/platforms/macos), Settings adds a **This Mac** group:

| Page                                             | Contents                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **This Mac** (`/settings/device`)                | App behavior, capabilities, browser login import and cookie sync, developer tools.            |
| **Permissions** (`/settings/device/permissions`) | macOS permission status, location preferences, computer presence.                             |
| **Talk → This Mac**                              | Voice Wake, push-to-talk, sounds, microphone, languages. Trigger words stay Gateway settings. |
| **Updates**                                      | App version, automatic updates, **Check for Updates**.                                        |

**Capabilities → Desktop sharing** (on by default) offers this Mac's Screen Sharing in **Systems** after pairing approval. It does not enable macOS Screen Sharing or affect **Computer Control**.

On iOS the group is **This iPhone** or **This iPad**, with appearance, notifications, camera, keep awake, health summaries, Diagnostics, Licenses, About, and Apple Watch. Permissions include limited contacts or photos access; precise location is read-only (**Open Settings**). Talk shows Voice Wake, Talk mode, Talk button, background Talk, and speakerphone.

<a id="feature-and-rpc-reference" />

## Settings pages and RPCs

| Page            | Gateway RPCs                                                         |
| --------------- | -------------------------------------------------------------------- |
| Channels        | `channels.status`, `web.login.*`, `config.patch`                     |
| Devices         | `device.pair.*`, `node.list`, `node.pair.*`, `system-presence`       |
| Agents          | `agents.update`                                                      |
| Models          | `models.authStatus`, `models.list`, `usage.status`, `sessions.usage` |
| Import memory   | `migrations.memory.plan`, `migrations.memory.apply`                  |
| Plugins, Skills | `plugins.*`, `skills.*`                                              |
| Secrets         | `secrets.store.*`                                                    |
| Exec approvals  | `exec.approvals.*`                                                   |
| Logs            | `logs.tail`                                                          |
| Updates         | `update.run`, `update.status`                                        |
| Advanced        | `config.get`, `config.set`, `config.apply`                           |

<a id="templates-labs" />

## Templates

**Customize → Templates** browses official Template packages from ClawHub. Review the files and capabilities, then **Add** creates an ordinary agent from that release and opens its chat. Delete it like any agent; shared plugins and MCP servers stay installed. See [Templates](/cli/templates).

`gateway.controlUi.experimental.templates: false` hides discovery and blocks new adds. Remove it or set `true` to restore.

## Speech bubbles

**Settings → Labs → Speech bubbles** sets `gateway.controlUi.experimental.chatBubbles` (default `false`). When on, Home uses bubbles and the View menu gets a per-conversation toggle; browser-local choices take precedence. Changes apply without a restart.

## Custom plugin UI

Enabled plugins can add native pages, widgets, actions, and view replacements. Native UI runs in the Control UI origin with each viewer's Gateway authority and is not sandboxed, so install only plugins you trust. See [Feature plugins](/plugins/feature-plugins).

| Key                                            | Default | Effect                                                                                                                                                                    |
| ---------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.controlUi.experimental.customPlugins` | `true`  | `false` blocks user-installed native UI. Hot-applies; reload tabs to clear running code. Enabled bundled views, sandboxed dashboard widgets, and MCP Apps are unaffected. |

Native UI needs HTTPS or a browser-trusted loopback URL.

<a id="import-assistant-memory" />

## Import agent memory

**Settings → Import memory** copies local Codex, Claude Code, or Hermes memory into an agent. The Gateway reads from its own host, not the browser computer.

1. Choose the destination agent.
2. Review the detected collections and filenames.
3. Select collections and confirm. Apply rebuilds the plan first.
4. If files exist, enable **Replace existing imports**, refresh, and confirm.

Codex imports `MEMORY.md` and `memory_summary.md`. Claude Code imports project auto-memory Markdown and a configured `autoMemoryDirectory`, not sessions, settings, or credentials. Files land under `memory/imports/` in the workspace; sources are never changed. Each apply needs `operator.admin`, creates a backup, and writes a redacted report. If an error says apply completed but the result was lost, check the report before importing again.

In **Ask OpenClaw**, `import memory` copies only new memory into the default agent, without previews or replacement.

See [Memory overview](/concepts/memory#import-from-coding-assistants).

## MCP page

The **MCP** page edits OpenClaw-managed servers under `mcp.servers`. It does not start transports.

1. Check summary counts and each server's transport, auth, filters, and timeouts.
2. Add, enable, disable, or remove servers. Choose Streamable HTTP, SSE, or stdio; stdio commands accept quoted arguments.
3. Edit the `mcp` section for environment, working directory, headers, TLS/mTLS, OAuth, tool filters, and Codex projection.
4. **Save** writes config; **Save & Publish** also applies it to the running Gateway.
5. Use `openclaw mcp status --verbose`, `openclaw mcp doctor --probe`, or `openclaw mcp reload` for diagnostics, live checks, or cache disposal.

Credential-bearing URLs are redacted. See [MCP](/cli/mcp).

## Activity tab

**Activity** (`/activity`) lists chat sessions, people, and a run inspector.

- **Sessions**: **Running** (up to 100) and **Recent**, filtered by person and **Last 7 / 15 / 30 / 90 days** (default 7). Newest input first. Automations, subagents, and system sessions are excluded; use **Sessions** for the full list.
- **People**: presence, local time, **Manage access** for admins, and a **Usage** token curve (default 30 days) for sessions they started.
- **Recaps**: one to three sentences per session from the agent's [utility model](/gateway/config-agents/models#agents-defaults-model), refreshed after a run ends. **Retry recap** retries after a cooldown. Read-only viewers see cached recaps only. Incognito and subagent sessions get none. Without a Gateway credential for the utility model, the Gateway logs “recap unavailable: no Gateway model credential”.
- **Branch PRs**: sessions with a GitHub checkout show PRs and line counts, or the branch diff before a PR exists.

The people filter uses the Gateway's full session associations: `sessions.list` accepts `involvingProfileId` and `includePeople`, and reports `peopleIncomplete` when participant history is incomplete.

Recaps follow the model policy of the session's human owner or authenticated creator. To stop recaps for an agent, set `utilityModel: ""`, which disables its other utility routing too. See [operator model policy](/gateway/operator-scopes#named-operator-roles).

To find an archived conversation, choose **Last 90 days** and **All sessions**, search its name, open it, and select **Unarchive**.

### Run inspector

Open `/activity?view=run&run=<percent-encoded-run-id>`, or `/activity?view=run&execution=<percent-encoded-execution-id>` for one execution. When a run correlates more than one execution, choose a returned candidate; the UI does not guess. It needs `operator.read` and a Gateway that advertises `audit.run.inspect`.

Collection is off by default: enable `logging.audit.executionIdentity`, restart, and record a new run. Records are kept up to 30 days and 100,000 rows.

| State            | Meaning                                                     |
| ---------------- | ----------------------------------------------------------- |
| Absent           | The owning boundary recorded no value.                      |
| Unattributed     | A supported path had no usable invoker.                     |
| Unknown          | Expected evidence is missing or unreadable.                 |
| Unsupported      | The path has no evidence or enforcement contract.           |
| Enforced         | The owner changed the outcome after validating the context. |
| Attribution only | Recorded without claiming authorization.                    |

Receipts load 50 at a time (**Load more receipts**); links add opaque `receipt=` and `decision=` parameters. **Restart inspection** recovers from an expired cursor. The ledger is best-effort and never shows prompts, commands, paths, or credentials. See [Audit history](/gateway/audit).

## Meetings page

**Pages → Meetings** (`/meetings`) reads saved meeting notes, separate from chat search.

- The library lists up to 50 meetings per page, newest first, with **In progress** and **No speech captured** states. Search by title or session/source ID. **Filters** offers provider, account, agent, and UTC date range.
- The reader opens **Summary**; **Transcript** shows timestamped speech with **Search within this transcript**. `/meetings?selector=...` links open Summary.
- While visible, the page refreshes every three seconds. Active captures summarize about every five minutes with the agent's utility model, labelled **Summary so far**; stopping saves a final summary.
- **Download Markdown** exports the transcript and summary; **Download JSONL** exports utterances. Browser exports stop at 4 MiB; use the [Transcripts CLI](/cli/transcripts) for larger ones.
- Access needs `operator.read` and a profile allowed to read the shared archive.

Configure capture in **Settings → Communications → Meeting capture**. Administrators change `transcripts.enabled` and `transcripts.autoStart` sources there; **Advanced settings** shows the full schema. If a restart interrupts a draft, the footer shows **Autosave paused after reconnect**; select **Save** to submit it. Leave the custom session ID empty for generated IDs; occupancy mode ignores it. See [capture configuration](/cli/transcripts#configuration).

Capture is opt-in: joining voice does not record. **Enabled** permits capture; **Armed** means subscribed, not recording. **Not active** and **Unknown** are distinct. Speech-to-text may incur provider usage. The UI does not play audio or delete transcripts.

Meetings reads the same records as `openclaw transcripts`, fed by Discord voice and the Google Meet, Microsoft Teams, and Zoom plugins.
