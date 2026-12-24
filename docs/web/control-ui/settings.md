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

Open Settings with Shift-Command-Comma (Apple) or Ctrl-Shift-Comma. **Back to app** or Escape returns to your previous page.

## Search settings

**Search settings** finds pages and fields. For example, search **font** to find the Appearance font controls. Add `tag:<name>`, such as `tag:storage`, to filter by tag. If fields fail to load, choose **Retry**.

## Saving changes

Form edits save automatically. These need **Save**: **Advanced → Raw**, **Channels**, **Team → Roles**, and **Agent settings → Files**.

| Situation                                    | What to do                                                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Couldn’t apply settings.**                 | Read the reason, then choose **Retry** or **Discard changes**. Discard removes all unsaved edits.          |
| Someone else changed the same setting        | Your draft is kept. In Channels, choose **Reload** to take the newer value or **Overwrite** to keep yours. |
| The connection drops while you edit          | Autosave pauses. After you reconnect, **Save** keeps the edits and **Reload Config** discards them.        |
| You switch Gateways before a change is saved | The change stays with its original Gateway. Reconnect there to retry, or discard it.                       |
| You close the tab with unsaved edits         | The browser asks for confirmation.                                                                         |

## Models and accounts

Choosing **Set up a model** from a chat or new session opens **Models** for that agent.

**Add account** saves a provider sign-in or API key for an agent. It does not select a model. If model restrictions hide every model of that provider, saving adds `<provider>/*` so its models appear. **Add account → On this Gateway** finds existing connections or opens [setup](/start/onboarding).

**Accounts** lists saved access. Keys from config or the environment are managed at their source.

| Action                      | Effect                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Sign out**                | Removes the saved sign-in.                                                                                |
| **Sign out on this device** | Removes the sign-in from this Gateway only; the provider grant and other devices keep working.            |
| **Disconnect account**      | Asks the provider to revoke the grant, then removes the sign-in. If the provider refuses, it stays saved. |
| Remove provider             | Removes its saved accounts and may stop active replies. The confirmation lists affected agents.           |

**Disconnect account** and **Remove provider** appear only when the provider plugin supports them.

When a sign-in expires, **Notifications** shows an alert that opens the right page to fix it. Dismissing it hides it in this browser only.

### Model pickers

- Search by model name or `provider/model`. **Custom model…** accepts a reference where supported.
- Effort and speed choices depend on the model. **Auto** speed is a timed fast-mode preference, not an inherited value. **Off** is an explicit choice.
- If the model no longer supports your saved choice, pick another value or **Default**.

### Model rows

**Models** sets global defaults for every agent. **Settings → Agents → Overview → Model selection** uses the same **Model**, **Effort**, and **Speed** rows for one agent. **Inherit default** removes the override; picking the shared value pins it.

Expand **More settings** for these rows:

| Row                    | Notes                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fallback model         | **Edit fallback chain** opens the ordered list. **No fallback model** turns fallbacks off. An agent with its own primary model and no fallbacks uses none. |
| Subagent model         | Sets `agents.defaults.subagents.model`. **Not set** keeps the parent session's model. See [sub-agent defaults](/tools/subagents/tool-reference).           |
| Utility model          | **Auto** uses the recommended small model. Per agent: **Inherit default**, **Disabled for this agent**, or a model.                                        |
| Utility fallback model | Same as Fallback model, for the utility model.                                                                                                             |
| Decision model         | Global or per-agent decision model.                                                                                                                        |

### First-run Models

Without a model, the Control UI opens `/settings/model-providers?firstRun=1`. Models found on the Gateway computer appear above **Connect a provider**. Nothing runs until you choose one. **Find local models** checks Ollama, LM Studio, and llama.cpp servers.

Reloading the browser resumes an unfinished setup. If the Gateway restarted, choose **Check again**.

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

The label and color appear in the page, the browser title, and the favicon. They are visible before sign-in.

## Appearance preferences

| Preference                                | Stored in                 |
| ----------------------------------------- | ------------------------- |
| Theme, theme mode, accent, fonts          | Your Gateway profile      |
| Language, chat display                    | Gateway config            |
| Text size, Lobster visits, Lobster sounds | This browser              |
| Browser and GitHub link choices           | This browser, per Gateway |

Without a profile, theme, mode, and accent are saved in Gateway config. A read-only connection changes only its own browser. See [Configuration reference](/gateway/configuration-reference#ui).

For the Lobster toggles and the Lobsterdex, see [The Lobster](/web/lobster).

## Browser tab icon

**Settings → Appearance → Browser tab icon** offers:

- **Default**: theme and environment icon.
- **Agent avatar**: the selected agent's avatar, with **Favicon shape** set to **Square**, **Rounded square**, or **Circle**.
- **Lobsterdex**: a lobster already unlocked in this browser.

The Home Screen preview uses a centered square crop of the artwork without the tab shape or activity dot. This fills the icon without stretching or changing the original picture. On iPhone or iPad, use **Share → Add to Home Screen** from the Control UI to use that artwork without creating an install link. Existing shortcuts may keep their old icon. To change an agent's image for everyone, use **Agent settings → Overview → Identity**.

## Installed app icon

To give a new web app a custom icon without changing your browser tab, open the Gateway directly in the browser you plan to install from. Sign in with a profile that has write access.

1. In **Settings → Appearance → Installed app icon**, choose **Use preview artwork** for the current Home Screen artwork, **Use current agent picture** when no custom preview is active, or **Upload custom picture** for a PNG, JPEG or WebP (up to 10 MB). The browser crops a square from the center. Keep important details away from the corners.
2. Select **Open install page**. On that page, choose **File → Add to Dock** in Safari on Mac, **Share → Add to Home Screen** on iPhone or iPad, or **Install app** in Chrome.

The installed app opens the normal Control UI. This does not change existing installations. On Mac, you can also open an installed web app's settings and click its icon to replace it.

Saving a picture uploads a copy to your Gateway. **Anyone with the unlisted install or image link who can reach the Gateway can view the copy without signing in.** Changing profiles or signing out hides the selection but does not revoke the link. To revoke the previous links, replace the picture or select **Use OpenClaw default** in the same profile and browser. This cannot remove copies already downloaded.

## Community invitation

The **Community** card at the bottom of the sidebar links to Discord. **Dismiss and don't show again** hides it in that browser.

To hide it for everyone using a Control UI deployment, run on the Gateway serving the UI:

```bash
openclaw config set gateway.controlUi.communityInvite false
```

Reload or reconnect to apply.

## Personal identity

Your Gateway profile has a display name, avatar, linked emails, and an optional verified GitHub identity. Edit it in **Settings → Profile → Identity**. It follows you across browsers.

- **Your access** shows your permissions. Request more through **Admin access**; an admin approves the device.
- **Personal instructions** stores your preferences in your personal `USER.md`, separate from the shared workspace file.
- On a single-user Gateway, everyone shares one owner profile. Its name defaults to the host account's full name, or **Owner**. On macOS, its avatar defaults to the host account picture; restart the Gateway to pick up a changed picture.
- For Discord linking, Profile suggests an account that is already linked or available.

### Saved accounts

**Settings → Profile → Saved accounts** manages your personal model accounts, the same ones as `openclaw models accounts login` (not the machine-local credentials of `models auth`). Sign-in needs a verified Gateway identity and `operator.write`; a shared token or device pairing is not enough. **Use for new sessions** sets your default; **Use shared default** clears it. Existing sessions keep their account. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

### GitHub

Sign-in through Cloudflare Access or Tailscale Serve with GitHub fills the read-only **GitHub account** row. **Git co-author credit** is on by default for verified accounts and controls future commits from shared sessions. See [User model](/concepts/user-model#gateway-profile-and-github-credit).

**Settings → Profile → GitHub accounts** shows **My GitHub**, the **Shared agent account**, and each agent's account. You connect only your own account; administrators manage the others. Your personal account is used only when you choose it for **Publish PR** or allow conversational publishing (off by default), never for agent shell commands. See [GitHub connections](/concepts/user-model#github-connections).

### Agent identity and files

Set an agent's name, emoji, and avatar under **Agent settings → Overview → Identity**; all clients share it. Agents without one get a generated face derived from the agent ID.

In **Agent settings → Files**, edit the agent's workspace files. **Add file** creates a missing optional file. If the file changed elsewhere, **Reload** takes the workspace file and **Overwrite** saves your draft. Save before you reload the page or change Gateways; drafts are lost.

In **Agent settings → Tools**, expand a group to browse its tools. See [Tool preview](/web/webchat#control-ui-agents-tools-panel).

<a id="gateway-host-status" />

## Gateway connection

In **Settings → Gateway**, enter the configured token or password in **Gateway secret**. The browser keeps a token for that tab only and never keeps a password after a reload.

To change the URL or secret, edit it and choose **Apply and reconnect**. A disconnected Gateway offers **Connect** or **Retry connection**. **Default session** sets the session this browser opens first.

| Card                 | Shows                                                                                | Requires        |
| -------------------- | ------------------------------------------------------------------------------------ | --------------- |
| **This computer**    | Gateway machine, LAN address, OS, runtime, uptime, CPU load, memory, and disk space. | `operator.read` |
| **Connection**       | Average ping and p50/p95/p99 round-trip times to the Gateway.                        | `operator.read` |
| **Gateway activity** | Process CPU, memory (RSS and heap), and event-loop delay.                            | `operator.read` |

Per-disk details need `operator.admin`. Ping is not model latency.

## Language support

The Control UI picks a language from your browser locale. Override it in **Settings → Appearance → Language**.

- Supported locales: `en`, `ar`, `ca`, `de`, `es`, `fa`, `fr`, `hi`, `id`, `it`, `ja-JP`, `ko`, `nl`, `pl`, `pt-BR`, `ru`, `sv`, `th`, `tr`, `uk`, `vi`, `zh-CN`, `zh-TW`
- New agents use the selected language for their greeting; existing messages are not translated.
- Missing translations fall back to English.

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

To import from tweakcn, open the [tweakcn editor](https://tweakcn.com/editor/theme), choose **Share**, and paste the link into Appearance. Theme URLs, raw IDs, and names such as `amethyst-haze` also work.

Selecting a different theme resets font and accent overrides to that theme's defaults.

Themes can also change the lobster mascot and its visitors. To build a theme, see [plugin themes](/plugins/manifest/surfaces#themes).

### Background

In **Appearance → Background**, choose **None** (default), **Theme artwork**, or **Custom image**, and toggle **New session page** and **Sessions** independently.

- Custom images: static JPEG, PNG, or WebP up to 8 MiB and 25 megapixels. The Gateway strips metadata and keeps one image. Uploading needs a profile with write access.
- **Faded** (default) or **Full bleed** set coverage; **Image visibility** sets strength.
- System contrast and transparency settings can hide the image.

### Accent and typography

**Accent color** overrides the theme accent. For an authenticated profile, precedence is `ui.accent` (profile), `ui.prefs.accent` (Gateway), `ui.seamColor` (operator), then the theme default. Choosing a theme stores `"theme"`, which uses the theme palette. **Restore default** clears only your profile value. Before downgrading to a Gateway whose `ui.prefs.accent` accepts only hex colors, replace a `"theme"` value with `#RRGGBB`.

**Typography** sets an **Interface** face and a **Chat prose** face. **Theme default** restores the theme fonts; **System** uses the system sans-serif stack. Code stays monospace.

### Rail shortcuts

Drag sessions, pages, plugins, or people into the rail. The order is saved to your profile as `ui.railShortcuts`. See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

## Opening links

In **Appearance → Chat**, **Open links outside OpenClaw** bypasses built-in readers (default off). An explicit [GitHub choice](/plugins/github) takes precedence for supported links.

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

Open a plugin to see its description, skills, tools, MCP servers, README, and release details.

| Plugin state        | Actions                                                    |
| ------------------- | ---------------------------------------------------------- |
| Not installed       | **Install**                                                |
| Installed, disabled | **Enable**, **Ask OpenClaw**, **Uninstall**, **Settings**  |
| Installed, enabled  | **Ask OpenClaw**, **Disable**, **Uninstall**, **Settings** |
| Bundled             | **Enable** or **Disable** only                             |

- **Install** accepts the plugin's declared capabilities without changing your hook and model permissions. Install-policy warnings still need acknowledgment. Ready plugins become enabled and [the default for the tools they serve](/plugins/manage-plugins#install-plugins); missing required configuration keeps them disabled.
- **Settings** opens plugin configuration and **Permissions**.
- Search covers [ClawHub](https://clawhub.ai/plugins). **Needs setup** means installed but missing configuration.
- Install, enable, disable, and remove apply without a Gateway restart. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
- Plugins with OAuth-backed MCP servers show **Sign in** under **Accounts** until an administrator signs in. `openclaw mcp login <name>` covers only servers under `mcp.servers`.

Reading the catalog and searching need `operator.read`. Installing, enabling, disabling, removing, and changing MCP servers need `operator.admin`.

**Skills** shows skill status, toggles, API key entry, and ClawHub skill search for the selected agent. **Skill workshop** lists learned skills with **Undo**; **Learn from past conversations** starts a session that reviews history.

### Plugin credentials

Leave a credential field empty to keep the stored value. Administrators can choose **Show API key** to reveal a stored value, or set a secret reference: source (`env`, `file`, `exec`, or `store`), provider alias, and identifier. References and environment values are never shown. Saving a reference does not test it.

Use [`openclaw plugins`](/cli/plugins) for npm, git, or local-path sources, updates, and advanced configuration.

## Updates

**Settings → Updates** (`/settings/updates`) shows the installed version, update policy, and current or last run. **Update Gateway…** shows the target and restart impact; **Update and restart** starts it. With no known target, it may reinstall the current version.

- Notices in **Notifications** appear for the `stable` and `beta` channels. The `dev` channel can still update manually.
- The page shows each step while the update runs and resumes after the Gateway restarts.
- If an update fails, the report shows where it stopped. Open **Step details** for the output, then use **Check status**, **Retry update**, or Triage.
- Every run keeps a report in the update history.

In the Mac app, **This Mac → Check for Updates…** updates the app; the signed app with a local Gateway uses **Update Mac app + Gateway**. See [Updating](/install/updating) and [Run history and reports](/cli/update#run-history-and-reports).

## Apps and extensions

**Apps** (`/apps`, also **Get the apps** in the agent menu) links every companion: the [iOS](/platforms/ios) and [Android](/platforms/android) apps with their Apple Watch and Wear OS companions, the [macOS](/platforms/macos), [Windows](/platforms/windows), and [Linux](/platforms/linux) desktop apps, the [Chrome extension](/tools/chrome-extension), the Plugins hub with [ClawHub](https://clawhub.ai), Discord, and docs.

## Settings

In **Ask OpenClaw**, send `explain error:` followed by the error text to get an explanation and one next step without calling a model. If the panel can't start, use the [terminal command](/cli/openclaw#explain-an-error-without-a-model).

**Settings → Team → Roles** manages [named operator roles](/gateway/operator-scopes#named-operator-roles) for `operator.admin`. Each role shows its people, GitHub mappings, and permissions. Tools beyond the participant defaults are marked **Added**. Edits save only on **Save**. You cannot delete the default role; **Delete** moves people to another role first. People reconnect when their role changes.

You can change a person's role only here, or with **Make permanent…** in a session's People section. **Make permanent…** moves the tools you allowed for that session into the person's role, or a copy of it.

Pending approvals add to the **Notifications** badge. Command approvals show **Runs on** with **This computer** or the paired device name. **Approval requested by session** names the requesting session.

### Native embed mode

This section is for app developers. Native hosts can inject `window.__OPENCLAW_NATIVE_EMBED__ = { platform: "ios", formFactor: "phone" }` at document start to show Settings without the dashboard around it. Platforms: `ios`, `macos`, `android`. Form factors: `phone`, `pad`, `desktop`.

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

`visible` controls presentation; `active` controls composer focus only.

### Side panel keyboard shortcuts

Press ⌘/ or Ctrl+/ to see all shortcuts. Each shortcut opens or closes its panel in the active chat, when that panel is available.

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

On iOS the group is **This iPhone** or **This iPad**, with app, permission, Apple Watch, and Talk settings.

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

**Settings → Labs → Speech bubbles** sets `gateway.controlUi.experimental.chatBubbles` (default `false`). When on, Home uses bubbles, and the View menu has a toggle for each conversation.

## Custom plugin UI

Enabled plugins can add native pages, widgets, actions, and view replacements. Native UI is not sandboxed and acts with each viewer's Gateway access, so install only plugins you trust. See [Feature plugins](/plugins/feature-plugins).

| Key                                            | Default | Effect                                                                                                               |
| ---------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `gateway.controlUi.experimental.customPlugins` | `true`  | `false` blocks native UI from plugins you installed. Bundled plugins are not affected. Reload open tabs to apply it. |

Native UI needs HTTPS or a browser-trusted loopback URL.

<a id="import-assistant-memory" />

## Import agent memory

**Settings → Import memory** copies local Codex, Claude Code, or Hermes memory into an agent. The Gateway reads from its own host, not the browser computer.

1. Choose the destination agent.
2. Review the detected collections and filenames.
3. Select collections and confirm.
4. If files exist, enable **Replace existing imports**, refresh, and confirm.

Codex imports `MEMORY.md` and `memory_summary.md`. Claude Code imports project auto-memory Markdown and a configured `autoMemoryDirectory`, not sessions, settings, or credentials. Files land under `memory/imports/` in the workspace; sources are never changed. Importing needs `operator.admin`. It creates a backup and a report. If an error says apply completed but the result was lost, check the report before importing again.

In **Ask OpenClaw**, `import memory` copies only new memory into the default agent, without previews or replacement.

See [Memory overview](/concepts/memory#import-from-coding-assistants).

## MCP page

The **MCP** page edits OpenClaw-managed servers under `mcp.servers`.

1. Add, enable, disable, or remove servers. Choose Streamable HTTP, SSE, or stdio; stdio commands accept quoted arguments.
2. Edit the `mcp` section for environment, working directory, headers, TLS/mTLS, OAuth, tool filters, and Codex settings.
3. Edits save automatically. You cannot undo removing a server.
4. To check servers, use `openclaw mcp status --verbose` or `openclaw mcp doctor --probe`. To reload them, use `openclaw mcp reload`.

See [MCP](/cli/mcp).

## Activity tab

**Activity** (`/activity`) lists chat sessions, people, and a run inspector.

- **Sessions**: **Running** (up to 100) and **Recent**, filtered by person and **Last 7 / 15 / 30 / 90 days** (default 7). Newest input first. Automations, subagents, and system sessions are excluded; use **Sessions** for the full list.
- **People**: presence, local time, **Manage access** for admins, and a **Usage** token curve (default 30 days) for sessions they started.
- **Recaps**: one to three sentences per session from the agent's [utility model](/gateway/config-agents/models#agents-defaults-model), refreshed after a run ends. Incognito and subagent sessions get none. If the Gateway logs “recap unavailable: no Gateway model credential”, add a credential for the utility model.
- **Branch PRs**: sessions with a GitHub checkout show PRs and line counts, or the branch diff before a PR exists.

To stop recaps for an agent, set `utilityModel: ""`. This also turns off its other utility tasks.

To find an archived conversation, choose **Last 90 days** and **All sessions**, search its name, open it, and select **Unarchive**.

### Run inspector

Open `/activity?view=run&run=<percent-encoded-run-id>`, or `/activity?view=run&execution=<percent-encoded-execution-id>` for one execution. If a run has several executions, choose one. You need `operator.read`.

Collection is off by default: enable `logging.audit.executionIdentity` and record a new run. Records are kept up to 30 days and 100,000 rows.

| State            | Meaning                                                    |
| ---------------- | ---------------------------------------------------------- |
| Absent           | No value was recorded.                                     |
| Unattributed     | OpenClaw could not tell who started it.                    |
| Unknown          | Expected evidence is missing or unreadable.                |
| Unsupported      | This path does not record evidence.                        |
| Enforced         | A policy check changed the outcome.                        |
| Attribution only | Recorded for information. It does not prove authorization. |

If the view expires, choose **Restart inspection**. The records are best-effort and never include prompts, commands, paths, or credentials. See [Audit history](/gateway/audit).

## Meetings page

**Pages → Meetings** (`/meetings`) reads saved meeting notes, separate from chat search.

- Search by title or ID, or use **Filters** for provider, account, agent, and UTC date range.
- The reader opens **Summary**; **Transcript** shows timestamped speech with **Search within this transcript**.
- An active capture updates **Summary so far** about every five minutes. Stopping saves a final summary.
- **Download Markdown** exports the transcript and summary; **Download JSONL** exports utterances. Browser exports stop at 4 MiB; use the [Transcripts CLI](/cli/transcripts) for larger ones.
- Access needs `operator.read` and a profile allowed to read the shared archive.

Set up capture in **Settings → Communications → Meeting capture**. Administrators change `transcripts.enabled` and `transcripts.autoStart` there. Leave the custom session ID empty to generate IDs. See [capture configuration](/cli/transcripts#configuration).

Capture is opt-in: joining voice does not record. **Enabled** permits capture; **Armed** means subscribed, not recording. Speech-to-text may incur provider costs. Sources are Discord voice and the Google Meet, Microsoft Teams, and Zoom plugins.

## Related

- [Control UI](/web/control-ui)
- [Sessions and sidebar](/web/control-ui/sessions-and-sidebar)
- [Configuration reference](/gateway/configuration-reference)
