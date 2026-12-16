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

Browser-settings upgrades support shapes written by releases shipped on or after July 1, 2026. Older top-level session selections are ignored; select a session again in the sidebar. Saved conversations remain on the Gateway.

**Back to app**, beside the **Settings** title, returns to the workspace page you were using before opening Settings, including its selected session and URL filters. On macOS, Settings leaves navigation to the title bar when its **Back** button is available. Escape does the same when an editor or dialog is not using that key. Moving between Settings pages does not change the return destination.

In **Search settings**, Escape clears the search before leaving Settings. While an input method is composing text, Escape stays with that input method instead of clearing the search or navigating away.

Use **Search settings** to find pages and configuration fields. Search for **Typography**, **font**, or **Chat prose** to jump to the Interface and Chat prose font controls in Appearance. Authored schema tags remain searchable with `tag:<name>` but are not displayed as field badges. Tags are not inferred from setting names, sensitivity, or complexity. For a field authored with a `storage` tag, combine it with text such as `Log tag:storage File`. Multiple tags require a field to match every tag.

Page-name matches remain available while configuration-field search loads. **Loading…** means field search is still incomplete. If it fails, page navigation remains available; choose **Retry** to load field results again.

Configuration field text and `tag:` comparisons ignore case and match canonically equivalent composed and decomposed Unicode text. Search normalizes only comparison copies; field values, labels, and stored tags keep their original text.

People search in **Session access**, the **New Session → Where** picker, and provider
search also match equivalent composed and decomposed Unicode text without changing
the original labels or identifiers. Filtering does not change sharing permissions.
The **Add account** search and command palette session-settings workspace
search use the same comparison-only matching. Filtering does not start sign-in or
change the selected provider, device, or project.

Choosing **Set up a model** from a chat or a new session opens **Models** for that agent. You can switch agents in Settings before connecting an account.

In **Models**, choose **Add account** to save a provider sign-in or API key for an agent.
**Accounts** lists saved access; keys supplied by config or the environment stay
managed at their source. **Sign out** removes a saved sign-in. When a provider
plugin supports it, the account shows **Sign out on this device** (removes the
saved sign-in from this Gateway only; the provider grant and other devices keep
working) and **Disconnect account** (asks the provider to revoke the grant, then
removes the saved sign-in; if the provider refuses, the sign-in stays saved and
you can try again). The plugin may name the disconnect action and add a link to
the provider's connected-apps page. Removing a provider
also removes its saved accounts and may stop active replies; the confirmation
explains whether shared accounts and other agents are affected.

Model menus with more than eight choices include search. Filter by model name or provider/model reference, then choose a result to apply it. Typing or dismissing the menu leaves the current selection unchanged. Short menus stay compact. Where custom entry is supported, choose **Custom model…** to enter a provider/model reference.

Custom model text stays in the field while background data refreshes, without
saving before the field's normal commit event. A newly committed model value
still replaces the displayed value.

When the Gateway rejects an invalid setting, **Couldn’t apply settings. Review your changes.** keeps your draft, shows the rejection reason, and offers **Retry** and **Discard changes**. Discard removes all unsaved configuration edits and reloads the saved settings. Edits entered while Discard waits for an earlier save remain pending; newer Form edits resume autosaving, and newer Raw edits remain available to save. Clearing a text field is an edit, not a discard: settings that accept an empty string keep that explicit value.

Typing in Form fields copies the edited path instead of cloning and formatting the full configuration on every keystroke. Full JSON formatting happens when saving or opening **Advanced → Raw**. The Raw editor still shows the current draft, including newer edits made while an earlier save is in flight.

Global model defaults apply to every agent. Switching the Settings agent while saving does not change the save target. If a save fails, **Retry** resubmits that change; after recovery, the controls follow the saved configuration, including later updates from another client.

In **Models**, thinking choices follow the primary model's reported reasoning levels, including provider-specific levels. Fast-mode choices follow its reported speed capabilities, with **Ultrafast** shown separately from **On**. A saved preference that is no longer supported stays visible but cannot be selected anew. A saved account-pinned model does not borrow speed capabilities from another account's catalog; unverified speed preferences remain visible but unavailable for new selections. Switching models does not rewrite a saved preference; choose another supported value or **Default** to return to model policy. **Auto** is a timed fast-mode preference, not inheritance.

Configuration edits, including reverting a value while a save is pending, survive configuration refreshes and reconnects. If a save's outcome is unknown, the UI keeps your draft and pauses unrelated settings writes until a refresh confirms the saved revision or you explicitly retry the save or discard the draft. Even when a reverted draft looks unchanged, managed UI reloads cannot lose the unresolved draft. The save indicator normally offers **Retry**, which repeats the failed Save or Apply operation. Plugin credential fields can report an unconfirmed save directly; in that case the indicator offers **Reload** to check what was saved without resubmitting. Seeing the old saved value after reconnect does not confirm that an earlier write has stopped; the UI keeps the uncertainty visible so a later commit cannot erase your revert. Changes from another writer retain the original draft and report a conflict instead of silently replacing your edits. Raw-editor drafts remain manual-save-only. Unsaved configuration edits live only in the open page: while an edit is unsaved or a save is still in flight, the browser asks for confirmation before an ordinary reload or tab close. Cancel keeps the draft; confirming discards it without saving.

An unsettled Save or Apply stays bound to its original Gateway. Switching Gateways does not transfer that pending change: reconnect to the original Gateway to retry it, or discard the retained draft before editing the new Gateway.

In Memory's **Settings** tab, unfinished number text such as `1e` restores the last accepted value when you leave the field, without removing its override. Deliberately clearing the field still removes the override, and valid edits save normally.

In **Models**, **Add account** offers the credential-only sign-in methods declared by installed provider plugins. Connecting saves the credential without selecting its starter model. If model restrictions hide every model of the provider, saving its API key or sign-in adds `<provider>/*` to them so its models appear in the model picker; restrictions that already name some of its models stay unchanged. Choose **Models → Add account → On this Gateway** to find existing connections or open [setup and explicit model activation](/start/onboarding). Saving credentials does not activate a model; testing and using a model remains a separate choice for the selected agent. If saving has already started, cancellation keeps the dialog open until the saved result arrives. Leaving the page closes pending sign-in input and lets an active save finish, so a later sign-in can start without losing saved accounts.

Model pickers show the authentication methods available to the selected agent. In **Models** settings, this muted information appears on the right of each open option row; the closed control shows only the model name and icon. A single subscription or an explicitly selected account includes its email when available; multiple accounts and mixed API/subscription credentials are shown without guessing which account will run. **Utility Model → Auto** also shows the recommended small model derived from the global primary model, including an explicit account selection inherited from that model. Providers without a recommended small model say so. Agent-specific overrides still take precedence when the agent runs; **Utility Model** lists each override by model name and links to the agent that uses it. If two models share a name, the list also shows the configured reference. If no exact catalog match has a name, the reference appears instead. If a linked agent is no longer available to you, its settings link does not open another agent. Choose **Open Agents settings** to return to the current selection.

**Settings → Agents → Overview → Model selection** uses the same **Model**, **Effort**, and **Speed** rows as **Models**. Each choice applies only to the selected agent, including the default agent. **Inherit default** removes an override; selecting the same value as the shared default pins that value. **Off** is an explicit speed preference, not inheritance.

Expand **More settings** for the fallback model, subagent model, utility model, utility fallback model, and decision model. On either fallback row, the picker changes the first fallback and keeps the rest in order. **Edit fallback chain** opens the full ordered list. **No fallback model** sets an empty chain; restoring the default removes the chain override. An agent with its own primary model and no configured fallbacks uses no fallbacks for that model.

To set one agent's utility model, open **Settings → Agents → Overview → More settings → Utility model**. **Inherit default** removes the agent's own primary, **Disabled for this agent** saves an empty primary, and a model choice saves that model. The agent's own utility fallbacks are kept, in order, for every choice. A configured model that is currently unavailable stays shown and selected.

**Models → More settings → Subagent model** sets `agents.defaults.subagents.model`, the model for subagents and for sessions that agents start. **Not set** clears it: a child of the same agent then keeps the model of the session that started it, and a child started under another agent uses that agent's own model. To set it for one agent, open **Settings → Agents → Overview → More settings → Subagent model**. That choice applies to children that run as that agent, and **Inherit default** removes it. A saved fallback chain is kept as written for every choice. A model named in the request still takes priority, and ACP runtime spawns follow their own rule; see [sub-agent defaults](/tools/subagents/tool-reference).

Account alerts in **Notifications** distinguish **Sign in** from **Update API key**. Accounts without a known recovery method show **Review account**. These actions open **Models** so you can repair the saved account.

Open panels share provider sign-in status. Configuration edits keep that status until the Gateway publishes updated authentication information; credential changes, reconnects, and expiry deadlines still refresh it.

A Gateway without a model opens first-run **Models** (`/settings/model-providers?firstRun=1`), the same page as **Settings → Models** for the agent the app is using. Models found on the Gateway's computer, such as an on-device model or a saved sign-in, appear above **Connect a provider**; nothing is tested or used until you choose it. **Find local models** checks local model servers such as Ollama, LM Studio and llama.cpp. A model activated from these first-run choices opens guided setup when it answers; an already configured model offers **Check model**, then **Continue setup**.

During first-run **Models**, reloading the browser resumes an unfinished provider wizard on the same running Gateway without repeating your answers. Continue from its current question, or choose **Cancel** to release provider choices once the Gateway confirms cancellation. Unsubmitted input is not saved. If the Gateway restarted or no longer has the wizard, **Check again** refreshes the current setup without starting another provider attempt; the recovery guard remains until a model can be verified or the pending attempt expires.

If a provider rejects a text reply, the wizard returns keyboard focus to that field so you can correct it without clicking back. Your draft is kept, and sensitive replies remain masked.

Channel setup also restores focus to a rejected text field while preserving its draft and masking, unless you have moved focus to another control while the reply was pending.

## Environment identity

When you run several Gateways, set `gateway.controlUi.environment` to distinguish their browser tabs and windows:

```json5
{
  gateway: {
    controlUi: {
      environment: { label: "edge", color: "amber" },
    },
  },
}
```

The environment adds a 2 px top stripe, an agent-avatar ring, label pills in the sidebar and narrow topbar, a browser-title suffix, and a matching favicon. The label is trimmed and must contain 1–24 characters. Available colors are `teal`, `amber`, `purple`, `coral`, `pink`, `blue`, `green`, `red`, and `gray`. The label and color are intentionally visible before sign-in; leave `environment` unset to keep the standard appearance unchanged.

## Appearance preferences

Personal Appearance preferences remain available when you cannot read Gateway-wide settings. Session observer and session-source settings require Gateway read access; unavailable reads do not stay marked as loading. A missing observer status does not mean that no utility model is configured.

## Browser tab icon

In **Settings → Appearance → Browser tab icon**, choose **Default**, **Agent avatar**, or **Lobsterdex**. Default keeps the theme and Gateway environment icon. Agent avatar follows the explicitly selected agent and falls back to Default when the avatar is unavailable. For agent avatars, **Favicon shape** offers **Square**, **Rounded square**, and **Circle**. Lobsterdex lets you choose a fixed lobster from those already unlocked in this browser. Activity and attention dots remain visible in the browser tab in every mode.

**Icon previews** shows how the artwork looks in a browser tab and as a Home Screen icon on Apple devices. The Control UI generates a matching square PNG from the selected artwork, without the favicon crop or its status dot, and sets it as the page's Apple touch icon. No artwork is uploaded as part of this setting. The browser and operating system determine which icon a shortcut uses. Existing shortcuts may retain their old icon until you recreate them.

The round and rounded-square **Android** previews show two representative launcher shapes. They are examples only and do not change the web app manifest or any installed icons. Depending on the browser and launcher, Android may use a manifest icon or fall back to the site's favicon, apply a different mask, or add a browser badge to a shortcut.

Lobsterdex unlocks stay browser-local; this setting does not sync your collection. On another browser where your chosen lobster is not unlocked, OpenClaw keeps the choice but shows Default until that lobster is unlocked or you select another source. There are no custom uploads, per-tab choices, or agent-specific overrides.

This setting only changes your tab icon. To customize an agent's image, use **Agent settings → Overview → Identity**; editing that image changes the shared agent identity, not only your favicon.

The choice is saved to your authenticated profile on the connected Gateway and has a browser-local mirror. Without a writable profile it stays local to the browser. This setting does not change other people's tab icons.

## Community invitation

The **Community** card at the bottom of the expanded sidebar links to Discord, Reddit, and X in new tabs. On phones, a compact card sits at the bottom of the navigation drawer without covering the session list.

The card stays hidden during setup and throughout the first visit, including after a reload. It can appear on a later visit in a new tab or window.

Select **Dismiss and don't show again** to hide the card in that browser. Existing saved dismissals continue to apply across navigation, reloads, and interface updates. Dismissal is browser-local and does not sync to other browsers. If a dismissal cannot be saved, the card stays hidden for the current page and a message explains that the preference could not be saved.

To hide Community for everyone using a Control UI deployment, run this on the Gateway serving that UI:

```bash
openclaw config set gateway.controlUi.communityInvite false
```

After the Gateway applies the change, reload the browser page or reconnect to pick it up. The setting belongs to the Gateway serving the UI, including when that UI connects to a different remote Gateway. Re-enabling it with `true` shows the card only in browsers that have not dismissed it.

## Personal identity

For Discord linking, Profile initially selects an already-linked Gateway account, even if it is unavailable for new links. Otherwise, it selects an available account when one exists. Refreshing account status preserves your selection while that account is still listed, even if it becomes unavailable.

A session writer can set or reset **Symbol & Color** for a session they own from the sidebar, Chat header, or Sessions page without Gateway-wide write access. Read-only access or access to someone else’s session does not grant this permission.

**Settings → Profile → Your access** shows your current permissions. To request broader access, use **Admin access**; an admin must approve this device separately.

**Personal instructions** keeps your preferences in your personal `USER.md`, separate from the shared workspace file. A missing profile asks you to sign in. If you’re already signed in but lack permission to view your own sessions, ask an admin for access instead. Your unsaved draft stays private when your profile or access changes.

Authenticated people have a durable Gateway profile with a display name, avatar, linked emails, and optional verified GitHub identity. Open **Settings → Profile → Identity** to update the editable fields. The profile follows the authenticated person across browsers; clearing browser site data does not delete it.

Profile photos load through authenticated Gateway routes in the online roster, person cards, and chat. Paired browsers use their approved read scopes. When the Mac app connects through an SSH tunnel to a trusted-proxy Gateway, image requests can use the connection's saved password if its paired credential is rejected. Credentials stay in request headers; profiles without an available image show initials.

On a single-user Gateway, unidentified operators share one durable owner profile across devices, including device-token reconnects. Its unset display name is seeded from the Gateway host account's full name, never its login name; saved names are never overwritten. Without a full name, the sidebar shows **Owner**. With `gateway.roles` configured, only token/password connections receive this owner profile; other unidentified connections see an explanation in Identity instead of editing controls. The owner profile has no email and grants no additional permissions.

On macOS, the owner's avatar defaults to the Gateway host account's user picture when no OpenClaw avatar is saved. This uses the Mac running the Gateway, including when you connect from another device. A saved avatar always takes priority. OpenClaw reads the picture locally and serves a resized copy through the authenticated avatar route; other people's profiles never inherit it. Restart the Gateway to pick up a changed macOS picture. If the picture cannot be read, initials remain visible.

**Settings → Profile → Saved accounts** shows the selected **Gateway**, saved **Person**, and **Scope: Personal**. Choose **Add account**, then a provider and sign-in method from the Gateway’s catalog. Browser/device sign-in, protected sign-in inputs, progress, and cancellation use one guided flow. These are the same personal accounts managed by `openclaw models accounts login`, not the machine-local system/agent credentials managed by `models auth`. Account controls follow the Gateway-assigned profile, including the shared owner profile on a single-user Gateway. Sign-in needs a verified Gateway identity and `operator.write` access, not admin access. The section distinguishes a missing identity, insufficient permission, a profile that hasn’t loaded, and a disconnected Gateway. It offers **Connection settings** when there’s no account profile, without showing provider sign-in inputs. Shared Gateway tokens and device pairing alone do not distinguish people on a multi-user Gateway. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

Choose **Use for new sessions** to set a **New session default**. Existing sessions keep their account choice. **Use shared default** clears only this personal default; saved accounts and existing sessions stay unchanged. Shared fallback rules still apply, so an account preference isn’t a billing guarantee.

**Linked emails** shows email addresses, not opaque trusted-proxy sign-in subjects. Issuer-qualified subjects remain bound to the same profile for authentication without becoming a default display name. Set a human-readable **Display name** to replace the generic profile label.

GitHub-backed sign-in through Cloudflare Access or Tailscale Serve fills the read-only **GitHub account** row with the verified public avatar and account link without replacing a custom OpenClaw avatar. **Git co-author credit** is a separate profile-wide toggle, on by default for verified accounts, that controls future commits from shared sessions. It stays editable for personal profiles without a single display account, including merged accounts on multiple enterprise hosts. See [User model](/concepts/user-model#gateway-profile-and-github-credit) for verification, retry, account-change, noreply privacy, and eligibility rules.

**Settings → Profile → GitHub accounts** shows **My GitHub** separately from the agents' accounts: the **Shared agent account**, used by every agent without its own account, and one row per agent showing the account it uses and whether it is shared or its own. An agent's account, own or shared, serves its commands, its authenticated dashboard data, and **Publish PR** unless you choose My GitHub. Identified people, including read-scoped operators, can connect and disconnect only their own account; administrators can also change the shared agent account and give any agent its own account, inline beneath that agent. Connecting My GitHub never changes sign-in identity, co-author preference, or agent accounts. Personal credentials support explicit Gateway-brokered **Publish PR** actions, not ordinary agent shell commands. See [GitHub connections](/concepts/user-model#github-connections).

Each agent's row shows its account, where that account comes from, and its verification status; **Agent settings → Tools → GitHub account** shows the same facts read-only, with credential type, OAuth expiry, and refresh state. Authenticated [GitHub Actions widgets](/tools/show-widget#read-github-actions-runs) use the agent's account. **Verified** confirms the account with GitHub; repository permissions are checked on each data request.

Credentials reserved for Control UI link previews are excluded from both agent authentication and its displayed status, including when the preview credential uses a SecretRef.

Set an agent's display name, emoji, and avatar under **Agent settings → Overview → Identity**. The identity is stored with that agent and is shared by Control UI clients. Where the transcript shows avatars, saved and streaming assistant replies use the configured agent image or text avatar. Agents without a configured avatar omit the repeated fallback icon.

Browser-wide avatar overrides from before July 2026 are no longer migrated; set the avatar for each agent instead.

In **Agent settings → Files**, an unread file stays unavailable for editing and preview until its content loads. If the initial read fails, choose **Refresh** to retry. Files already loaded and retained drafts stay editable during refresh; **Reset** becomes available once the current file content loads. Unsaved edits stay with their agent when you switch file tabs or select another agent and return. Returning reads the current file from disk while preserving your edits. If the file or the agent’s workspace changed, saving reports a conflict and keeps the draft: **Reload** adopts the current workspace file, while **Overwrite** explicitly saves your draft there. These drafts live only in the open Agents settings page: save before leaving the page, reloading the browser, or changing Gateway connections. An ordinary reconnect preserves them.

Elsewhere, agents without a custom image or emoji use a generated face that fills the circular avatar. Its color, eyes, mouth, and solid or pastel background come from the agent ID, so the same agent keeps the same face across reloads and clients. Renaming the agent's display name does not change its face. Generated faces are decorative and do not indicate activity or model choice.

<a id="gateway-host-status" />

## Gateway connection

The **Connection** page shows the Gateway connection and this tab’s saved sign-in.
It uses one **Gateway secret** field for the configured
token or password. The Gateway accepts either wire field; its auth mode selects
the configured secret. After a successful token-mode connection, the UI remembers
the secret in session storage for the current browser tab and Gateway only.
Passwords stay in memory and are never persisted.

**Settings → Gateway** shows **Connected** without a Connect action when the
connection is healthy and unchanged. Editing the URL or secret reveals **Apply
and reconnect** and **Discard changes**. While a connection attempt is running,
unchanged settings show a disabled **Connecting…** or **Reconnecting…** action.
Editing the URL or secret enables **Apply and reconnect**, so you can replace a
connection that is stuck retrying. A disconnected connection offers **Connect**
or **Retry connection**.
Open **Connection details** for authentication and heartbeat information, or use
its **Reconnect** action to troubleshoot the current connection.

The separate **Session** section saves the **Default session** for the current
Gateway in this browser without reconnecting. Session edits and connection edits
have independent Save/Apply and Discard actions. Switching Gateways restores
that Gateway's saved session selection.

Open **Settings → Gateway** to see the **This computer** card with the Gateway machine, LAN address, operating system, runtime, uptime, CPU load, memory, and space for each mounted local disk. Linux EFI boot partitions mounted at `/boot/efi` or `/efi` are omitted. The card shares a ten-second `system.info` refresh with the activity graphs while visible; mounted-disk discovery and state-directory disk space reuse thirty-second snapshots. Machine name, CPU count, and CPU model are sampled once when the Gateway process starts; restart the Gateway to reflect CPU topology changes. Process counters, load averages, and event-loop health stay live on every request. Linux disk sampling reads filesystem statistics directly and does not require the `df` utility. The RPC requires the `operator.read` scope. If mounted-disk discovery is unavailable, the card retains the state-directory disk reading when available. Disk paths, including the state directory, are returned only to `operator.admin` connections; read-only connections receive the state volume's total and free space without a path, so the card shows no per-disk meters. Connections without the required scope omit the card. Shimmer placeholders appear while the first stats are being fetched and remain still with reduced motion enabled; refreshes keep the previous readings and uptime visible. Disk paths appear in their labels without duplicate tooltips.

The **Connection** card also shows average ping and p50, p95, and p99 round-trip
times in milliseconds. It samples every ten seconds while the page is visible
and summarizes the last 100 successful samples from the current connection.
The sample count makes small sets visible; p95 and p99 become more useful as
samples accumulate. Reconnecting, switching Gateways, or leaving the page resets
the readings. Transient failures are excluded and shown as a retry notice.
Ping and host activity require `operator.read` and their advertised Gateway
methods. When either diagnostic is unavailable or denied, it settles as unavailable
instead of repeatedly requesting access or claiming to retry. The connection can
remain healthy, and browser-local connection settings remain usable. A fresh
connection or refreshed capabilities can make the diagnostics available again.

The ping graph shows individual round trips. **Gateway activity** uses the same
CPU, process memory, and event-loop delay graphs as the debug overlay, with up to
100 snapshots sampled every ten seconds while visible. CPU includes event-loop
utilization, memory shows process RSS and used heap, and delay shows the Gateway's
event-loop p99 and maximum delay. These are Gateway process measurements, separate
from connection ping and the machine-wide **This computer** readings below.
Gateway, Appearance, Devices, Systems, and System busyness share status reads for the same connection,
so opening the tray alongside Settings does not multiply `system.info` traffic.
Hidden tabs pause these reads and resume when visible. Cached samples retain their
original timestamp and measured round-trip time.
Activity polling reads process counters through `system.info`, without running
the full task and session inspection used by the operator `status` report.

Ping measures a lightweight `last-heartbeat` request over the existing WebSocket,
including Gateway request handling. It is not ICMP ping or model response time.

## Language support

The Control UI localizes itself on first load based on your browser locale. To override it later, open **Settings → Appearance → Language**.

- Supported locales: `en`, `ar`, `ca`, `de`, `es`, `fa`, `fr`, `hi`, `id`, `it`, `ja-JP`, `ko`, `nl`, `pl`, `pt-BR`, `ru`, `sv`, `th`, `tr`, `uk`, `vi`, `zh-CN`, `zh-TW`
- Non-English translations are lazy-loaded in the browser.
- The selected locale is saved in browser storage and reused on future visits. When you create an agent, its saved greeting and first role question use the language selected at creation. Changing the language does not translate existing messages.
- Missing translation keys fall back to English. Catalan (`ca`) uses English until its first post-merge locale refresh completes.

Docs translations are generated for the same non-English locale set except Catalan, including Swedish (`sv`) once its first translation refresh completes. The custom docs website supports these locales, including Thai (`th`) and Persian (`fa`).

## Appearance themes

Ask the agent to list themes, choose one by name or description, or design and apply a new theme. The `theme` tool uses the same catalog and profile selection as Appearance. Plugin themes and agent-created personal themes appear alongside built-ins with their names and descriptions. Profile theme changes reach connected browsers live; plugin theme additions, updates, and removals take effect after plugin hot reload without restarting the Gateway or reloading the browser. If a selected plugin theme becomes unavailable, Claw renders temporarily and the selection returns when the theme is available again. A loading error in Appearance offers **Retry** to refresh the catalog and palette.

Custom and inherited accent colors keep the selected theme’s new-session and send icon colors. Their button fills adjust only when needed for contrast; the selected accent remains unchanged for other surfaces.

Personal theme definitions are saved to your authenticated Gateway profile. Existing browser-local tweakcn imports remain local and are never uploaded automatically. The agent reports a selection as saved; a browser that is offline applies it when it next connects. Reconnecting preserves your pending local choices while refreshing other appearance preferences from your profile. A theme that supplies only one color mode uses that mode even when the preference is System. Explicit accent and font overrides continue to take precedence over the theme.

The Appearance panel has the built-in Claw, Knot, Dash, Absolutely, Tide, Beacon, Phosphor, CRT, Manuscript, Rosé, and Miami themes (Claw is default), plus themes contributed by enabled plugins, personal themes saved through the agent, and one browser-local tweakcn import slot. Each theme ships its own self-hosted typeface, loaded only when selected or previewed: Claw uses Instrument Sans, Knot uses Geist, Dash pairs DM Sans with Fraunces for chat prose, Absolutely pairs Space Grotesk with Lora for chat prose, Tide uses IBM Plex Sans, Rosé uses DM Sans, and Miami uses Space Grotesk. Beacon targets WCAG AAA (7:1) contrast with the Atkinson Hyperlegible Next typeface for low vision, bright sunlight, projectors, and low-quality panels. Phosphor and CRT set the entire surface, chat prose included, in JetBrains Mono — Phosphor as green-on-glass, CRT as a white-on-black console with squared corners. Manuscript is the one light-first theme: parchment and iron-gall ink with a lapis accent, set entirely in the Lora serif, with a candlelit dark mode. To import a theme, open the [tweakcn editor](https://tweakcn.com/editor/theme), choose or create a theme, click **Share**, and paste the copied link into Appearance. The importer also accepts `https://tweakcn.com/r/themes/<id>` registry URLs, editor URLs like `https://tweakcn.com/editor/theme?theme=amethyst-haze`, relative `/themes/<id>` paths, raw theme IDs, and default theme names such as `amethyst-haze`.

Theme stylesheets can set `--chat-composer-corner-shape` (default `superellipse(1.5)`; `round` in Safari and other WebKit browsers) to give the chat composer a different corner family, such as `scoop scoop round round`, in browsers that draw `corner-shape`; other browsers keep the circular corners.

Themes can choose a neutral prompt mark instead of the lobster mascot and supply their own long-wait status vocabulary. They can also add occasional penguin or fedora visitors to the composer ledge and occasional hats on agent avatars from the `fedora`, `crown`, `santa`, `party`, and `pumpkin` catalog. A theme without the mascot hides the resident lobster and visiting lobster strangers while ordinary ledge traffic continues under the unchanged **Lobster visits** toggle. A theme can also hide **Lobsterdex**, including its visit and sound controls and collected-lobster tab icons. This preserves your collection, saved tab icon, and visit preferences; switching back to a theme that shows Lobsterdex restores them. Hiding Lobsterdex alone does not change mascot or critter behavior. See the [theme definition fields](/tools/theme#create-and-apply-a-personal-theme) for the portable settings and limits.

Theme cards preview each theme’s own background and accent colors in the current color mode, independently of the selected theme or accent override. A theme with only one color mode uses that palette in both previews.

Plugin themes can also bring their own SVG hats and composer visitors through [declared artwork](/plugins/manifest/surfaces#themes).

Background artwork defaults to **None**: changing themes applies the palette without adding decoration. Choose **Theme** under **Appearance → Background → Artwork** to show the theme’s artwork on the enabled surfaces. Every built-in theme includes matching light and dark artwork, which follows the selected mode, including System. Plugin themes can [declare their own light and dark backgrounds](/plugins/manifest/surfaces#themes), which are dimmed like a custom image; personal and imported palettes, and plugin themes without artwork for the current mode, use neutral artwork. Saved artwork choices are preserved when you switch themes.

In **Appearance → Background**, choose **None**, **Theme artwork**, or **Custom image**. **New session page** and **Sessions** are independent: hiding a background does not delete your image. Choosing a custom image for the first time starts with **Sessions** turned off. Later edits preserve your placement choices. Changing themes, fonts, accent, or color mode does not replace an explicit image or re-enable **None**. Without a personal profile, None, theme artwork, placement, presentation, and visibility are saved only in this browser for the selected Gateway. You can opt out without signing in; private uploads still require a profile.

Custom images belong to your authenticated profile, not the shared conversation. Upload a static JPEG, PNG, or WebP up to 8 MiB and 25 megapixels. The Gateway resizes it to at most 2560 pixels on the longest side, strips metadata, and saves a normalized JPEG of at most 2 MiB. The original file is not retained. You can keep one image; **Replace image** replaces it and **Remove image** deletes it. Choosing None or theme artwork retains the image for later use. Uploading requires profile write access; the Control UI explains when a personal profile or permission is unavailable.

Choose **Faded** to fade artwork into the canvas, or **Full bleed** to keep it across the full canvas. Both protect text contrast using the active palette; the modes change coverage, not readability. Custom-image visibility is bounded even at maximum strength, and Full bleed always retains a theme-colored overlay. Faded is the default when no presentation mode is saved. Both modes keep the composer and user-message bubbles solid and fade the artwork near the top bar. **Image visibility** adjusts decorative strength; moving its slider briefly previews the background in Settings. Plugin theme artwork keeps its palette-safe strength at or below the default; above it, the slider lifts the artwork toward the same fixed cap custom images stop at, reaching it at 100%. Source and presentation are independent, so changing or removing an image does not reset the selected mode.

A missing image leaves the normal theme-colored canvas. Disabled surfaces do not request the private image. Increased contrast and forced colors suppress decorative imagery; reduced transparency suppresses custom artwork and restores opaque writing surfaces. No external image host is contacted.

Themes imported from tweakcn are stored only in the current browser profile; they are not written to gateway config and do not sync across devices. Replacing the imported theme updates the one local slot; clearing it switches back to Claw if the imported theme was active.

Selecting a **different theme** in Appearance applies its complete default look, clearing the interface and chat font overrides and selecting its own accent palette. You can customize the fonts and accent afterward. Selecting the same theme, reloading, reconnecting, receiving synced preferences, or changing light/dark mode does not reset those customizations. Language, text size, chat display, and other unrelated preferences are unchanged.

The mounted UI keeps a live display-preference snapshot for its connected Gateway. Local changes and same-Gateway browser-tab edits update open composers without a reload. Sidebar width, personal rail shortcuts, and pinned agents also update across tabs; collapsing the sidebar stays local to each tab. Resizing the sidebar preserves shortcuts changed in another tab. Selecting a different Gateway in another tab does not retarget the current tab. Credentials remain owned by the connection, separate from this display snapshot.

Personal rail shortcuts start with **Automations**, **Customize**, and **Usage**, and their order syncs across devices for an authenticated Gateway profile with write access. Add shortcuts by dragging sessions, pages, plugins, or people into the rail. After upgrading, older sidebar order and pins are not carried over: the rail uses the new `ui.railShortcuts` preference and browser-local `railShortcuts` field. Old values remain stored but are ignored. Shortcuts saved under the new identity remain unchanged; profiles without a saved list do not import shared navigation or pinned sessions. On read-only connections or connections without a durable profile, navigation changes stay browser-local and never write shared Gateway configuration. The Sessions owner filter is stored in the browser per Gateway and profile; its default is **All owners**, except guests, who start with **Involving me**. Sidebar width and scroll position remain browser-specific. Agent-switcher pins are a separate browser-profile preference. See [Navigation rail](/web/control-ui/sessions-and-sidebar#navigation-rail).

Choose an **Accent color** preset or custom color in Appearance to override the active theme's accent. For an authenticated Gateway profile, the accent precedence is the profile's `ui.accent` preference, the gateway-wide `ui.prefs.accent` setting, the operator-configured `ui.seamColor`, and finally the active theme's default. A theme selection stores the explicit `"theme"` accent preference, which uses the selected theme's complete palette in both light and dark modes instead of inheriting gateway-wide color overrides. **Restore default** clears only that profile's preference, leaving the gateway-wide settings unchanged. Connections without an authenticated profile keep the existing gateway-wide preference behavior.

Existing unset and hex accents keep their meaning; upgrades do not migrate or reset saved preferences. Older Control UI readers that do not recognize the profile value `"theme"` fall back to inherited colors. Before downgrading to a Gateway whose `ui.prefs.accent` accepts only hex colors, remove a configured `"theme"` value or replace it with `#RRGGBB`. This adds no database schema version or preference key.

The **Typography** block lets you choose an **Interface** face and a separate **Chat prose** face. **Theme default** for both Interface and Chat prose restore the theme’s typography; Dash and Absolutely keep their own serif chat defaults. **System** uses the system sans-serif stack without loading a webfont. Code keeps its monospace stack. Opening either picker loads the self-hosted specimens on demand; startup loads only the active faces. Font overrides follow an authenticated Gateway profile, with a browser-local mirror for instant boot. Without a profile, they stay in that browser and are never written to `openclaw.json`.

Appearance also has a Text size setting. It applies to chat text, composer text, tool cards, and chat sidebars, and keeps text inputs at least 16px so mobile Safari does not auto-zoom on focus.

Modal dialogs honor your operating system's reduced-motion preference, opening and closing without entrance or exit animations when it is enabled.

Appearance also carries the **Lobster visits** and **Lobster sounds** toggles and the Lobsterdex. Both toggles are browser-local. See [The Lobster](/web/lobster) for what the composer visitors do and how to turn them off for good.

When your connection is bound to an authenticated Gateway profile, theme, theme mode, and accent color are saved to that profile instead of the gateway config. They follow you across devices without changing anyone else's appearance, override gateway-wide `ui.prefs` values, and update your connected clients live. Connections without an authenticated profile continue syncing these preferences through the gateway config exactly as before. Language and chat display preferences remain gateway-config preferences for every connection. Each browser keeps a local mirror for instant boot, and text size remains browser-local. An explicitly read-only connection applies preference changes only in that browser. Changes made while offline remain queued until a later connection can write their applicable preferences; on a read-only reconnect, they continue to behave as browser-local preferences. See [Configuration reference](/gateway/configuration-reference#ui).

## Opening links

Under **Settings → Appearance → Chat**, enable **Open links outside OpenClaw**
to open web links outside OpenClaw instead of in built-in readers or browser panels.
In a web browser, links use ordinary browser navigation; in a native app, they open
in the system's default browser. The switch is off by default, preserving current
behavior. Turning it off restores built-in readers and any existing **Open links
in Control UI browser** preference. Explicit context-menu choices still work.

This preference is stored only in the current browser or app webview, separately
for each Gateway. It does not change shared Gateway configuration or sync across
devices. Clearing site data resets it. Internal OpenClaw navigation and downloads
are unchanged.

## Session sources

Open the sidebar's **Filter & sort** menu and choose **Session sources…** to
control automatic discovery of **Claude Code**, **Codex**, **OpenCode**, and **Pi** sessions
on this Gateway and paired devices.
The same controls live in **Settings → Appearance → Session sources**; searching
Settings for the coding app's name and **sessions** opens them directly.

Only sources whose owning plugin is installed appear: **Anthropic** for Claude Code,
**Codex**, **OpenCode**, and **ACPX** for Pi. Installed but disabled plugins still expose
their discovery preference; the plugin must be enabled for discovery to run.

The **Show … sessions** switches control discovery on the Gateway and eligible paired
computers. They use each plugin's existing discovery
preference and apply to everyone on that Gateway. Changes save automatically and
require a Gateway restart. **Manage plugins** opens installation and enablement controls.
Pi uses ACPX's `piSessionCatalog.enabled` preference; the other sources use their plugin's
`sessionCatalog.enabled` preference. Disabling discovery leaves the provider
and harness settings unchanged.

Fresh installations start Claude Code and Codex discovery off. OpenCode and Pi currently
default to on. Existing installations retain their previous settings, including older
implicit-on defaults. **Hide from sidebar**
in a catalog's menu remains a separate browser-only presentation preference.

## Manage plugins

Open **Plugins** in the sidebar, or use `/settings/plugins` relative to the
configured Control UI base path, to browse and manage plugins without leaving
the Control UI. For example, a base path of `/openclaw` uses
`/openclaw/settings/plugins`. The page is always available, even when every
optional plugin is disabled.

The **Plugins** hub at `/plugins` browses the catalog. Its **Skills** and
**Skill workshop** tabs open the per-agent skill manager at `/skills` and Skill
Workshop at `/skills/workshop`. **Settings → Plugins** at `/settings/plugins`
shows the searchable local inventory. Select a plugin to open its overview.
Catalog browsing and search load independently of that inventory. Installation
stays disabled until the Gateway confirms the current inventory and permissions.
If the Gateway disconnects while the catalog is open, search and filter choices
are kept and results reload when it reconnects.

Opening a plugin shows its description, publisher when available, skills, tools,
MCP servers, and full README on one overview. Installed tools use their display
names when available. Tools with the same name also show their identifiers so
you can tell them apart. Select a tool with details to see its identifier and full
description. Select an MCP server to open a dialog with its published endpoint, transport,
authentication method, requested permissions, and setup notes when available.
These describe the connection; account connection status is shown separately.
Plugins can bundle multiple MCP servers. The metadata rail shows available release details, categories, repository, and
documentation. Security audits link to ClawHub.

Installed, disabled plugins put **Enable** first as the primary action, followed
by **Ask OpenClaw**. Enabled plugins put primary **Ask OpenClaw** first, followed
by **Disable**. Both rows then offer **Uninstall** when removable and an icon
button for **Settings**. Uninstalled plugins put **Install** first. **Install**
starts installation immediately and accepts the staged plugin’s declared
capabilities without changing your hook and model permissions. Configured
install-policy warnings still require an explicit acknowledgment. Installing from
a catalog overview keeps the same URL. Its progress popover shows the reported
steps and elapsed time, including runtime application. Installed actions appear
only after the Gateway returns the final result.
Ready new plugins become enabled; missing required configuration or an existing
disabled choice keeps them disabled. **Settings** opens an addressable
editor with plugin configuration and editable **Permissions** controls; Back returns
to the overview. If those settings can't load, **Retry** below the editor search
loads the configuration and its schema again without saving anything. If a change
to an ordinary plugin setting fails to save, check the Settings save indicator for
the reason and recovery actions. Your unsaved changes stay in the editor.
Existing `#configuration` links still open the editor. Local controls and the
installed README remain available when optional ClawHub metadata cannot load.
The **Featured** shelf and its **View all** list keep ClawHub’s curated order.
Plugins already on this Gateway show **Installed** instead of **Install**, even
when disabled. Each category shelf and its **View all** list show ClawHub’s pinned
plugins in their chosen order, then other official plugins, then community plugins.
Within each unpinned group, higher download counts come first. Installed plugins
stay visible in the categories where they are pinned, even when disabled. You can
find other installed plugins through search. Computer use groups interactive
desktop and browser control. Other and uncategorized plugins remain available
through search and installed-plugin management instead of homepage sections.
Search queries
[ClawHub](https://clawhub.ai/plugins) without leaving the page. In search results,
**Needs setup** means the plugin is installed but needs configuration before you can enable it. Catalog detail
links use `/plugins/<catalog-id>`; installed-only links use
`/settings/plugins/<plugin-id>`. Both show the same overview and actions.
When you open an entry from browse or search, the overview shows the artwork,
name, description, and publisher already available in the catalog while the
remaining details load.

Open a skill on a plugin detail page to read its `SKILL.md` in a dialog without
leaving the page. Installed and catalog plugins use the same read-only viewer.
Catalog previews stay pinned to the selected release and do not install or
execute the plugin. Reading a preview requires `operator.read`.

The **Skills** tab keeps the skill status report, enable/disable toggles, API
key entry, and inline ClawHub skill search, scoped to the selected agent. The
filter remains available while the installed inventory loads; inventory status
and installation wait for the inventory and destination checks to finish. The
**Skill workshop** tab shows [learned skills](/tools/skill-workshop) with their
use counts and recent changes with **Undo**. **Learn from past conversations** opens
a normal session with the selected agent's configured model and permitted tools.
The agent chooses which history and skills to inspect, following the current
Workshop mode. Chat shows progress, results, and normal stop and follow-up controls.

Included plugins are already present on the Gateway and show **Enable** or
**Disable** instead of **Install**. For example, Workboard is included with
OpenClaw but disabled by default, so its action is **Enable**. Bundled plugins
cannot be removed, only disabled.

Reading the catalog and searching ClawHub require `operator.read`. Installing,
enabling, disabling, or removing a plugin and changing MCP servers require
`operator.admin`; those actions stay disabled for read-only operators.

Plugin-declared credential fields support masked key entry and an inline key-signup
link. The eye reveals the key you are entering. With no new key entered,
administrators can choose **Show API key** to retrieve the stored literal for that
field and current config revision. A revealed saved value is hidden again when
the field, configuration revision, or Gateway connection changes. Secret references
and environment values are never resolved or revealed. Leaving an empty input
unchanged preserves its existing credential.

Administrators can inspect and edit a declared credential's secret reference: its
source (`env`, `file`, `exec`, or `store`), provider alias, and identifier. The
Gateway returns that metadata only for the selected field and current config
revision, without resolving the secret. **Cancel** removes this field's unsaved
reference change, including after a rejected save, while preserving other edits.
If Cancel cannot confirm the discard, the dialog keeps the draft and shows a brief
notification; background refreshes cannot replace the pending Cancel read.
**Save** waits for the existing Settings write to be acknowledged; the dialog
cannot be dismissed while that write is pending. If OpenClaw cannot confirm a
credential save, it keeps the draft and shows one notification. **Reload** in the
save indicator checks the saved configuration without resending the draft.
**Discard changes** remains available for intentionally removing all unsaved
configuration edits. If Settings recovery blocks saving or discarding the
reference, **Close** keeps the configuration draft and returns you to the
recovery instructions in Settings. An invalid stored credential is explained
beside its field, and stale revisions require a fresh read. Read-only config
permits inspection but disables changes.
Environment fallback is inspect-only:
change the variable at its source. Saving a reference does not rotate a secret or
verify a provider connection. Fields without declared credential metadata retain
the ordinary schema editor.

ClawHub installs run through the Gateway and keep the same trust, integrity,
and plugin-install policy checks as other Gateway-mediated installs. Install,
enable, disable, and remove actions wait for runtime application without
restarting the Gateway. Ordinary plugin config edits also apply automatically
in the default hybrid reload mode. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect)
for application failures, cleanup warnings, and source-edit reloads.
Plugins that declare OAuth-backed MCP servers list them under **Accounts** on
the plugin's page; an administrator selects **Sign in** to sign in once after
the plugin is added. Until then, the plugin page, the plugin's catalog card, and
the chat install card show **Sign in** where the Install button was. The catalog
card shows it instead of its installed status, and the plugin page shows it instead
of the **Enabled** switch; both return after sign-in. `openclaw mcp login <name>` signs in only to servers
defined under `mcp.servers`, not to servers a plugin declares.

The page intentionally focuses on inventory, discovery, install, enablement,
and removal. Use [`openclaw plugins`](/cli/plugins) for arbitrary npm, git, or
local-path sources, updates, and advanced plugin configuration.

## Updates

Open **Settings → Updates** (`/settings/updates`) to check the installed version,
update policy, and active or most recent update. **Update Gateway…** opens a
confirmation showing the target and restart impact. Choose **Update and restart**
to start; canceling leaves the Gateway untouched.

In the Mac app, **This Mac → Check for Updates…** checks for app updates.
The separate Gateway action updates the connected Gateway. When no update target
is known, its description and confirmation warn that it may reinstall the current
version and restart the Gateway.

Update notices in **Notifications** and the account menu appear only for the
`stable` and `beta` channels. The `dev` channel can still check and start updates
here manually, and active update progress and recovery messages remain visible.
Update toasts show the outcome and any recovery guidance. Open **Settings → Updates**
for the full report.
Expand a recorded update in **Notifications → System** and choose **View update details**
to open its report without starting another update.

For `dev` git updates, the confirmation, run report, and available-update status
show the installed → target short commit SHAs on a separate line below the commit
count. **Compare on GitHub** opens a comparison when the tracked upstream is
a GitHub repository; other installs show plain revisions. This distinguishes
revisions that share a version number.
After a checkout refresh, the count, revisions, and comparison link describe the
same checked upstream. An automatic update campaign keeps its announced target;
its displayed comparison stays bound to that target. If the installed revision
has changed, the campaign shows its target without an outdated count or link.
Commit details from a different comparison stay hidden.

After confirmation, one update view shows the ordered phases, current or last
step details, and verification results for the service, version, plugins,
channels, and inference. The details area follows new lines until you scroll up.
Running phases and steps show their elapsed time. Steps that record no output
while they run, such as building a `dev` git update, name the step and show how
long it has been running instead of an empty details area. There is no
percentage or time estimate.
When the Gateway schedules its restart, the dialog shows **Restart scheduled ·
the Gateway is still running** for as long as the same connection stays up. The
dialog stays open with **Gateway restarting…** while the connection is down.
After reconnecting, it reads the same run from the Gateway; reloading the page
also restores the active or latest run in Settings.

Every completed run keeps a report, including success. Failed runs retain
**Check status**, **Retry update**, and Triage recovery actions. The sidebar update
card shows the active phase and opens the same view. A completed run can appear
there for up to 24 hours until you acknowledge it in that browser.

The report is shared with chat and the CLI. See [Updating](/install/updating)
for installation-specific behavior and [Run history and reports](/cli/update#run-history-and-reports)
for inspecting a run from the Gateway host. In the signed macOS app, an app-owned
local Gateway still uses **Update Mac app + Gateway** and the native update flow.

## Apps and extensions

Open **Apps** from the sidebar’s **Pages** view, the command palette, or the
sidebar agent menu (**Get the apps**), or use `/apps` relative to the
configured Control UI base path. The page collects install links for every
OpenClaw companion surface: the [iOS](/platforms/ios) and
[Android](/platforms/android) apps, the Apple Watch and Wear OS companions
bundled with them, the [macOS](/platforms/macos), [Windows](/platforms/windows),
and [Linux](/platforms/linux) desktop apps, the
[Chrome extension](/tools/chrome-extension), the in-app Plugins hub with
[ClawHub](https://clawhub.ai), and the Discord community and docs.

Plugin apps appear directly in the sidebar’s **Pages** view, not in this
companion-app directory. Opening a plugin app still uses its dedicated app
conversation. If it needs a backing session while its agent is still starting,
closing the app or changing its agent or conversation cancels that pending
creation. Keeping the app open lets creation finish when the agent is ready.

## Settings

Inside **Settings**, the dedicated sidebar puts the **Settings** title, agent picker, and any back arrow on one row, followed by a **Search settings** field for quickly finding settings sections. **Ask OpenClaw** sits above the **Preferences** group.

To check an error in a ready **Ask OpenClaw** chat, send `explain error:` followed
by the error text with private values removed. OpenClaw explains recognized
errors and suggests one next step without running it or asking the configured
model. If the panel can't start, use the [terminal command](/cli/openclaw#explain-an-error-without-a-model).

Form edits save automatically. If the connection changes while edits are pending,
autosave pauses until you choose **Save** to keep them or **Reload Config** to
discard them and load the current configuration. A successful reload resumes
autosave for new edits; an offline reload keeps the pending draft.

**Channels** are the exception: channel settings save only when you select
**Save**. They hold connection settings such as bot tokens, and writing a
half-typed value can restart the channel against it, so they don't autosave.
While a channel has edits, its dialog footer shows **Unsaved changes** with
**Discard** and **Save**. Close the dialog, press Escape, or click outside it to
return to the list without saving. Reopen the channel to continue editing.
If a Save needs attention, the dialog still asks what to do. **Run setup**
also asks you to resolve pending edits before it starts. Leaving the page keeps the edits
without saving them: a notice names every channel with edits, and each of those
channels shows **Unsaved changes** in the list until you save or discard.
If a field you edited was changed elsewhere in the meantime, Save writes
nothing and names the field: **Reload** takes the newer value, **Overwrite**
keeps yours. If the connection drops during Save, the dialog checks the saved
configuration once reconnected and shows whether the change was saved.

**Settings → Team → Roles** manages [named operator roles](/gateway/operator-scopes#named-operator-roles)
for administrators (`operator.admin`). The list shows the role for people without
one, how many GitHub logins are mapped, and each role with the people who
currently resolve to it. Opening a role shows what it allows in the person's own
sessions and in sessions they're invited to, then its settings: other people's
sessions, sandboxing, agents, invited access, the agent's permission and tools
on invited turns, and Gateway permissions. Role edits save only when you select
**Save**. Returning to the list keeps the draft and marks the role **Unsaved changes**.
Reopen it to continue editing, save, or discard the changes. If someone else changed the role after you started editing, Save
writes nothing and **Reload** shows their version. **New role** starts from a
preset, **Duplicate** copies a role (optionally moving some of its people to the
copy), **Assign people** changes each chosen person's role, and **Delete** first
moves the role's people and GitHub mappings to another role. The default role
can't be deleted. People whose role changes reconnect. This is the only place
in the Control UI to change an existing person's role; Remote access shows each
member's role and picks one only when inviting.

Devices node-binding controls also pause while configuration reloads, so a pending
read cannot overwrite a new selection.

When Advanced settings reconnects, a form with an already loaded schema stays
visible at your reading position while the schema refreshes. Form and Setup
controls cannot be edited until that refresh finishes. The first load still
shows **Loading schema…** until a schema is available.

In an agent's **Tools** tab, expand a tool group to browse its tools and policy
details. Browser Find searches group summaries and tools in expanded groups.
Selecting a tool in **Tool preview** opens its group and focuses its details.
The preview shows the current session by name when available, or by its
session key.
**Link to this tool** opens the same details in a new tab or from a saved URL,
without changing the tool's access. Collapsing a group closes its tool details.

In an agent's **Files** editor, **Add file** opens a missing optional workspace
document. Saving creates it only if it is still missing. If another editor or
process creates it first, the editor keeps your draft and reports a conflict.
**Reload** takes the current file; **Overwrite** reloads its current version and
then saves your draft against that version. Drafts keep their original file
version when you switch agents or refresh. If a remote workspace provider cannot
create files exclusively, saving explains how to update it or create the file on
that host and reload it; it does not overwrite a file silently.

**Native embed mode.** Native hosts can inject `window.__OPENCLAW_NATIVE_EMBED__ = { platform: "ios", formFactor: "phone" }` at document start to show settings without Dashboard navigation chrome. Supported platforms are `ios`, `macos`, and `android`; form factors are `phone`, `pad`, and `desktop`. In this mode, `/settings` lists the same visible groups and destinations as the settings sidebar. Every embedded route outside the settings root provides a Back button and title, including pages reached through links or tabs such as Memory import, Plugins, and Skill Workshop. Back follows app navigation history; direct links fall back to the nearest settings parent (Memory for Memory import) or `/settings`. Layouts respect device safe areas and use touch controls at phone widths. The flag changes presentation only: Gateway scopes and the existing native device-settings capability still determine which settings are available. Ordinary browser loads keep their existing navigation.

**Native conversation surface.** A native chat window can opt into a single web
conversation by injecting these globals at document start in the trusted main frame:

```js
window.__OPENCLAW_NATIVE_EMBED__ = {
  platform: "macos",
  formFactor: "desktop",
  surface: "conversation",
};
window.__OPENCLAW_NATIVE_CONVERSATION__ = { contract: 1 };
```

Chat keeps its pane header, transcript, composer, side panels, and overlays. The
embedded Back/title heading and agent selector are omitted, and saved split panes
are not restored. The web owns sending, drafts, and conversation interactions;
the native window owns its surrounding navigation. Omitting `surface` preserves
the settings embed described above.

The host installs `window.webkit.messageHandlers.openclawConversation.postMessage`
with Promise replies `{ ok: true }` or `{ ok: false, error }`. The lazy bridge
publishes `__OPENCLAW_NATIVE_CONVERSATION_DOCUMENT__ = { contract: 1, documentId }`
before sending `ready`. Messages carry the contract and a document ID. Command
results echo the originating request's document ID, including `stale-document`
rejections, so they cannot match another document's request. The host must verify
the current document's ID before adopting readiness and clear its binding on navigation, reload, or process termination.

Native commands use the `openclaw:native-conversation-command` window event with
`detail: { contract: 1, documentId, requestId, type, payload }`. Supported commands
are `navigate { agentId, sessionKey }`, `presentation { visible, active }`, and
`focus-composer {}`. Each request receives one `command-result`; stale document
IDs return `stale-document`, and unknown commands return `unsupported`. Navigation
switches sessions in place and reports success after the target state reaches the
host. It settles within 15 seconds of receipt, including queued commands and host
acknowledgements; failures return `navigate-timeout` or `navigate-rejected`.
The deadline measures elapsed time, so system-clock corrections do not consume or renew it.
The `visible` flag controls pane presentation. A visible, inactive window keeps
rendering and accepting navigation; `active` only gates composer focus requests.
Change-only `state` messages carry a monotonic revision,
agent/session context, title, run activity, and connection state. Web session changes
send `route-changed`; non-chat destinations send `open-dashboard { path, search? }`
and leave the current conversation in place. Existing transcript file links,
session links, and side-panel actions keep their in-pane handlers. A failed
Dashboard handoff shows a toast without leaving the conversation.
The shared wire types and validation
live in `ui/src/app/native-conversation-bridge.ts`.

Choice fields that accept an explicit `null` value show it as a dropdown option. For optional fields, `null` remains distinct from clearing the setting or selecting its default. Rejected choices, such as a duplicate in a unique-value list, leave the previous selection in place.

For an empty integer field without a default, step buttons initialize positive-only or negative-only ranges at the permitted endpoint, matching keyboard arrows. For example, a field with a minimum of 1 starts at 1 on the first increment.

Incomplete array-row edits stay with their item when you remove earlier rows or edit other settings. Correct the field to save its new value.

When you remove a list item or map entry with the keyboard, focus moves to the next remaining row, to the previous row after removing the last one, or to the collection's add button once it is empty. A rejected removal keeps focus on its remove button.

On desktop web, the active agent’s avatar appears at the top of the icon rail. Clicking it opens the agent menu; in team mode the identity opens the workspace menu. Command-palette search (⌘K) sits below the Pages, Sessions, and Online buttons. Each view has one header row. In Sessions, its title is the owner-filter chip (**My sessions**, **Involving me**, **All owners**, or a person’s name), followed by the remaining filters and a collapse button. The rail owns **New session**, which opens the team new-session menu in team mode; **Home** at the bottom of the icon rail toggles the Home panel and reflects the active agent’s Home activity and attention state. The rail’s **Notifications** badge flags items that need attention, such as model accounts that need sign-in. Open **Notifications** to inspect those items. A red dot on the **Automations** clock means at least one automation in the current agent view has failed. Open Automations to inspect its runs. Automations with a result you have not opened yet are listed under **Unread** in the Automations sidebar. The rail identity shows the agent's avatar (identity image or emoji), with its name in the accessible label and no hover tooltip; active-run status appears on the owning session row. Its menu starts with **Create new agent**, followed by **Show all** when multiple agents are configured, then compact agent rows. **Show all** groups sessions by agent in the sidebar without leaving the current page; choosing a named row opens that agent's main conversation. Hover or keyboard-focus an agent row to reveal its settings gear, which opens that agent's settings without selecting the row. The selector has no pin controls, search field, or separate active-agent actions. Creation requires administrator access and starts with a dialog to name the agent and choose or generate its avatar. Submitting immediately opens the named agent’s chat and selects its row at the top. OpenClaw verifies inference before saving the agent and its named greeting or enabling replies; a failed check explains the problem without creating an agent. The agent asks you to choose one of four roles, then asks for more detail about what you want to achieve. The conversation remains available when you leave and return. Choosing an agent scopes Chat plus Usage, Automations, Workboard, and Sessions to that agent. Each scoped page exposes an **Agent** control with **All agents** as an escape; this widens the shared page scope without changing the concrete chat agent, while direct session links still open their target. The Agents settings page keeps its own [URL selection](/web/urls#route-table) and does not follow the shared page scope. The profile icon at the bottom of the navigation rail remains available offline, with connection state in its accessible label and tooltip. It opens the app/account menu, whose profile identity header is followed by **Settings**, **Updates**, **Usage**, **Get the apps**, **Help** (**Get support** for official OpenClaw support, Discord for social chat, Docs for self-service help, and the changelog), an offline retry action when needed, the version/build chip, and the color-mode toggle. The build chip opens the About page. When the gateway runs from a source checkout on a branch other than `main`, the footer also shows that branch name in red so a non-release gateway is obvious at a glance (release installs never show it). Shift-Command-Comma on Apple platforms or Ctrl-Shift-Comma elsewhere opens **Settings** without overriding the browser's plain Command-Comma shortcut. Collapsing the sidebar (⌘B) hides the navigation list while keeping the icon rail and its personal shortcuts available. Clicking the active rail view toggles its list; selecting another view opens that list. Opening Home or a pinned session, page, plugin, or person collapses the list on desktop while keeping the rail available. The rail keeps its own width instead of reducing the saved list width. The sidebar is the only navigation chrome on desktop, with no top bar. Narrow viewports swap the sidebar for a slide-over drawer behind a compact header row holding the drawer toggle, brand, and command-palette search; on phones, Chat absorbs that navigation row into its title bar, with the menu and search controls beside the session title.

The macOS Web experience and Tauri desktop app on macOS, Linux, and Windows share the desktop web rail and panel layout, with panel and content headers centered in the 52px titlebar row.
On desktop web and in these apps, Sessions, Pages, and Online have a trailing **Collapse sidebar** button; the Sessions title is followed by its filter control. **New session** stays in the rail and opens the team new-session menu in team mode. Collapsing leaves only **Expand sidebar** beside the persistent rail.
Search stays in the rail, and native back/forward buttons precede the content title in both expanded and collapsed layouts.
On macOS, the panel title clears the traffic lights and the rail retains a draggable top inset; Linux/Windows align the rail with the top row and reserve the top-right caption buttons.
Navigation uses regular browser history; the macOS app also supports trackpad swipe gestures.

The bottom-left account footer, including the Settings sidebar, shows **Suspending…** while the Gateway prepares or drains work and **Suspended** once suspension is ready. Restart status takes precedence. During reconnect, fresh suspension reports from the Gateway keep that state visible; unexplained disconnects show **Offline**. The suspension indicator clears when the Gateway accepts work again or its last suspension report expires.

Sidebar visibility belongs to the current tab and is not remembered across tabs, windows, or reloads; the sidebar's width is still remembered. On desktop, new tabs, direct links, bookmarks, and reloads start with the sidebar expanded. Middle-click or Cmd/Ctrl-click a session to open it in a new tab without changing the original tab. Press ⌘B on Mac or Ctrl+B on Windows/Linux to collapse or expand the sidebar in the current tab.

Pending approvals also contribute to the rail’s **Notifications** attention badge.
Open **Notifications** to inspect them and navigate to the Approvals page. Command approvals
show **Runs on** with **This computer** for the Gateway’s computer or the paired
device’s name. Approval history keeps the recorded decision and resolution reason,
including decisions made elsewhere.

When an approval appears inline in a different session, **Approval requested by session**
uses the requesting session's loaded title, not the open conversation's title. If that
metadata is unavailable, the normal session-name fallback remains until it loads.
This label does not change which request the approval buttons resolve.

### Side panel keyboard shortcuts

The side panel **+** menu and the keyboard shortcut overview (⌘/ on Apple
platforms, Ctrl+/ elsewhere) show the same panel shortcuts. A shortcut opens its
panel, activates an existing hidden tab, or closes the panel when it is visible.
Only the active, presented chat pane responds, including while the composer has
focus. Availability follows the menu: Terminal, Browser, Desktop, and Discussion
need their corresponding capabilities; Dashboard needs an available session board
and is omitted in compact panes. Conversation has no shortcut.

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

Command+Option chords accept Option symbols through the physical key; Ctrl+Alt chords require the matching ASCII letter to preserve non-ASCII AltGr text. Dead keys and composition are ignored.

The new panel chords include Option/Alt to avoid browser actions such as developer
tools, Read Aloud, and find previous, and OpenClaw's existing debug-overlay shortcut.
The existing Terminal, Files, and Side chat bindings are unchanged.

<a id="this-mac-macos-app" />

### This device (macOS and iOS apps)

Inside the [macOS app](/platforms/macos), Settings includes a **This Mac** group
for settings on that Mac. **This Mac** (`/settings/device`) contains app behavior,
device capabilities, browser login import and cookie sync, and developer tools.
**Capabilities → Desktop sharing** is enabled by default and makes this Mac's
existing Screen Sharing service available in **Systems** after pairing approval.
It is separate from agent **Computer Control** and **Keep computer awake**.
Changing it reconnects this Mac automatically; it does not change the remote
Gateway host's desktop setting or enable macOS Screen Sharing.
**Permissions** (`/settings/device/permissions`) shows macOS permission status
and actions, location preferences, and active computer presence.

**Talk** adds a **This Mac** section for Voice Wake, push-to-talk, sounds,
microphone, and languages. **Updates** adds the app version, automatic update
preference, and **Check for Updates**. These device settings appear only inside
the OpenClaw app; ordinary browsers keep the Gateway settings. Talk trigger words
are Gateway settings and remain available in every browser.

On iOS, the group is **This iPhone** or **This iPad**. The device page shows
appearance, notifications, camera, keep awake, and health summaries when
available, plus actions to open Diagnostics, Licenses, About, and Apple Watch.
Only settings published by the app appear; iOS does not show Mac browser or
app-update controls. Permissions include the access published by the device,
including limited access to contacts or photos. Precise location is read-only
on iOS; **Open Settings** opens the system setting. Talk shows the device's
Voice Wake, Talk mode, Talk button, background Talk, and speakerphone controls.

<a id="templates-labs" />

## Templates

Open **Customize → Templates** (find **Customize** in **Pages** if it is not
pinned), visit `/templates`, or choose **New agent → Browse templates** in the
agent switcher to browse official Template packages from ClawHub on the
**Templates** page. Search the catalog, review the files and
capabilities a Template will install, then select **Add** to create its agent.
Opening a catalog entry keeps the selected published version in its detail link,
so the files you review and the agent you add use the same release. A detail link
without a version opens the latest published release.
Add creates an ordinary agent and opens its chat. It does not create a separate
installed Template to update or remove. Delete the agent through normal agent
controls; shared plugins and MCP servers remain installed. See
[Templates](/cli/templates) for the package contract and local-source CLI commands.

Templates are available by default without a settings switch. An existing
`gateway.controlUi.experimental.templates: false` remains an advanced opt-out
that hides discovery and blocks new Add operations. Set it to `true` or remove it
to restore availability. Existing agents keep running. The former `/agents`
overview is removed.

## Speech bubbles

**Settings → Labs → Speech bubbles** controls
`gateway.controlUi.experimental.chatBubbles` (off by default). Enabling it makes
Home use bubbles by default and exposes the per-conversation View menu toggle.
Browser-local on/off choices take precedence over the Home default. Turning the
lab off hides the toggle and restores the standard view everywhere, without
clearing those choices; turning it back on restores them. Changes apply in open
Control UI pages without restarting the Gateway.

## Custom plugin UI

Enabled plugins can add native pages, widgets, actions, and view replacements
by default. Custom plugin UI is no longer a Labs setting. Installed plugin
details and existing enable reviews disclose native UI from the inspected
manifest; catalog install surfaces explain that plugin code may also include
native UI when the catalog does not provide that information.

Only install plugins from authors you trust: native UI runs in the Control UI
origin with each signed-in viewer's Gateway authority. It is not sandboxed.
All plugin APIs remain experimental; see
[Feature plugins](/plugins/feature-plugins) for authoring and the trust model.

The existing `gateway.controlUi.experimental.customPlugins: false` remains an
advanced opt-out for user-installed native UI. Existing explicit `false` values
stay off on upgrade; omission and `true` allow native UI. Changes hot-apply and
refresh connected pages without a Gateway restart. After disabling, reload
browser tabs to clear JavaScript that already ran. Enabled bundled plugin views,
backend operations, sandboxed dashboard widgets, and MCP Apps are unaffected.

Authenticated native UI requires HTTPS or a browser-trusted loopback URL.
On non-local plain HTTP, plugin pages explain how to open a supported URL;
dashboard pairing and backend plugin operations remain available.

<a id="import-assistant-memory" />

## Import agent memory

Open **Settings** → **Import memory** to bring local Codex, Claude Code, or Hermes memory
into an OpenClaw agent. The Gateway discovers supported local memory on its own
host, so a remote Control UI imports from the Gateway computer rather than the
browser computer.

If the agent list fails to load, the page shows the Gateway error. Select
**Refresh** to try again; **Settings → Memory** provides **Retry** for the same failure.

1. Choose the destination agent.
2. Review the detected source collections and Markdown filenames. File contents
   are not sent in the plan response or displayed in the page.
3. Select the collections to import and confirm. Apply rebuilds the plan before
   writing so stale selections fail safely.
4. If files already exist, enable **Replace existing imports**, refresh the
   preview, and confirm the replacement.

Codex imports only its consolidated `MEMORY.md` and `memory_summary.md`. Claude
Code imports Markdown from project auto-memory directories and a configured
`autoMemoryDirectory`; it does not import sessions, settings, instructions, or
credentials through this page. Files are copied below `memory/imports/` in the
selected workspace, where the active memory plugin can index them. Sources are
never changed.

For a narrower conversational path, open **Settings → Ask OpenClaw** and say
`import memory`. The chat wizard copies only new detected memory into the
existing default agent workspace; it does not choose another destination agent
or replace conflicts. It reports each source's confirmed copy count and warns
when a failure may have happened after a partial copy. Use the dedicated Import
Memory page when you need destination selection, a file preview, or replacement.

If an error says that apply completed but its result could not be returned,
inspect the migration report and destination files before starting another
import. Retrying the same pending request reuses its recorded outcome while
the Gateway retains it. A plugin cleanup warning does not undo completed copies.

Planning and applying require `operator.admin`. Every apply creates a verified
OpenClaw backup when state exists, writes a redacted migration report, and keeps
item-level backups before replacing existing destination files. See
[Memory overview](/concepts/memory#import-from-coding-assistants) for paths and
recall behavior.

## MCP page

The dedicated MCP page is an operator view for OpenClaw-managed MCP servers under `mcp.servers`. It does not start MCP transports by itself; use it to inspect and edit saved config, then use `openclaw mcp doctor --probe` when you need live server proof.

Typical workflow:

1. Open **MCP** from the sidebar.
2. Check the summary cards for total, enabled, OAuth, and filtered server counts.
3. Review each server row for transport, enablement, auth, filters, timeouts, and command hints.
4. Add, enable, disable, or remove servers directly on the MCP page. Choose Streamable HTTP, SSE, or stdio explicitly; stdio command lines accept quoted arguments such as paths with spaces. Use the **Plugins** page for one-click plugin installs and discovery.
5. Edit the scoped `mcp` config section for advanced server fields such as environment variables, working directories, headers, TLS/mTLS paths, OAuth metadata, tool filters, and Codex projection metadata.
6. Use **Save** for a config write, or **Save & Publish** when the running Gateway should apply the changed config.
7. Run `openclaw mcp status --verbose`, `openclaw mcp doctor --probe`, or `openclaw mcp reload` from a terminal for static diagnostics, live proof, or cached-runtime disposal.

The page redacts credential-bearing URL-like values before rendering and quotes server names in command snippets so copied commands still work with spaces or shell metacharacters. Full CLI and config reference: [MCP](/cli/mcp).

## Activity tab

Open **Activity** from the sidebar’s **Pages** view, or visit `/activity` under the Control UI's base path. It shows the session list, a page for each person, and a deep-link inspector. Old `?view=live` links open the session list.

- **Sessions** are listed as **Running** and **Recent**, with search, an **All sessions** person choice and a **Last 7 / 15 / 30 / 90 days** period (default 7). Running lists the sessions running now, whatever the period or how many recent sessions match, up to 100; when more are running, a note under Running shows how many are listed. Sessions sort newest first by their latest input or completed run. Running rows show a running indicator; other rows show their age, or an unread dot when there is activity you have not seen. Internal completion-delivery attempts do not advance the latest-input time. Pins do not affect this order. While you read farther down the list, session details still update without reordering it. The list catches up automatically when you return to the top and stop scrolling. The avatar shows who started the session, with the agent in the lower right. Sessions without a human creator or owner show the agent alone. The metadata line shows the session group, branch or pull request with its diff, cloud environment, machine and origin. Rows with no metadata show the recap right under the title. Up to three images the agent delivered in the session appear below the recap. Activity shows chats only, both here and on person profiles. Running, Recent, search results and counts exclude automation sessions, subagent runs and internal system sessions. Chats with an attached automation still appear. Open **Sessions** for the broader list.
- Choosing a person opens their page: presence and local time, **Manage access** for admins, a **Usage** curve of their tokens per day for the selected period (default 30 days) with its token and session totals, and their Running and Recent sessions. Usage counts sessions the person started, not every session they joined. If a report is incomplete, the profile retries once for that person. If the data is still unavailable, choose **Retry**. A complete report with no usage shows zero. The curve starts on the day the person joined unless earlier usage was recorded. **Usage** collapses; that choice is kept in this browser for every person.
- Each session can show a rolling recap in one to three sentences: what was done and where the work stands. Recaps use the agent's [utility model](/gateway/config-agents/models#agents-defaults-model) and are shared across clients and Gateway restarts. The activity list uses shimmer placeholders while first loading. Once a session is shown, its empty recap shows **Updating recap…** while being generated; an existing recap stays visible and shimmers while refreshing. If Activity can’t write a recap, it keeps the last saved recap. If there’s no saved recap, it shows a short preview of the assistant’s last reply when available. Activity skips the preview when it could be a failed chat’s error notice. **Retry recap** requests another attempt after the Gateway's cooldown. Read-only viewers can read cached recaps but cannot request generation. On a page with mixed permissions, view-only sessions do not block recap generation for writable sessions.
- Sessions with a GitHub checkout show associated branch PRs and their added/removed line counts. Hover or keyboard-focus a PR to preview its details, or select it to open GitHub. Before an open PR exists, the branch shows its diff against the default branch, including uncommitted work. These are checkout/PR statistics, not cumulative session edit counts; unavailable counts stay hidden, and retained stale data carries a warning.
- Branch PR cache and quota-backoff windows use elapsed time, so wall-clock corrections do not shorten or extend them.
- **Run inspector** is deep-link only and reads the Gateway's durable, immutable `audit.run.inspect` safe-only projection. The RPC contains required `decisionDisplays` and never a raw `decisions` field. Open `/activity?view=run&run=<percent-encoded-run-id>` directly. Reloading or revisiting the link queries the Gateway again; it never reconstructs identity from browser-local events.

The session list owns its query independently of the sidebar. Its people filter uses the Gateway's full visible-session associations before pagination, not the four-avatar participant preview. `sessions.list` accepts `involvingProfileId` and `includePeople`; the response reports the resolved selected profile ID, bounded people counts, and `peopleIncomplete`. Only Gateway profiles appear as people. Remote, agent, and unresolved identities cannot acquire profile names or links through an equal raw ID. Counts and dates describe associated sessions, not a person's last input; recorded participation, verified creation, and assigned responsibility remain distinct from permission to see a session. Old profile links follow profile merges. The people popover notes incomplete participant history; a footer identifies truncated results.

The session list collects session-change events in a randomized four-to-five-second window that later events cannot postpone. After an automatic refresh completes, the next waits three times its duration, bounded between five and 15 seconds. When a metadata patch is for a session outside the loaded list and the event does not identify that person, their page groups it into a refresh after about a minute. Changes to sharing or profile identity still refresh the page immediately when it is visible. Event-driven refreshes pause while the browser tab is hidden and catch up once when you return, respecting that cooldown. Changing filters or retrying a failed request still loads immediately. The sidebar's session capability also [reuses row snapshots and paces list reads](/web/control-ui/sessions-and-sidebar#sidebar-navigation). Activity links retain their search and people filters during initial loading and navigation.

The Gateway refreshes recaps after a run ends, not when a turn starts or new input arrives. A shared queue runs at most two recap calls at once and retries temporary overload or rate-limit failures up to three times with increasing delays, honoring provider retry timing. Without a usable Gateway credential for the utility model, the recap becomes unavailable immediately and the Gateway records “recap unavailable: no Gateway model credential” without attempting a provider call or scheduling retries. Authentication, configuration, and exhausted subscription failures require correction before retrying. Idle sessions make no repeated model calls, including when concurrent recap requests carry an older cached recap. Archiving retains the recap and requests catch-up; an agent still running in an archived session can update it when work finishes. Reopening requests a freshness check; new work is recapped after its run ends. Older sessions backfill in bounded chronological chunks when requested from Activity. Recaps read user and assistant conversation text, preferring final answers and skipping tool calls/results. Existing cached recaps gradually adopt the shorter format through the same queue while retaining their previous coverage. Incognito sessions and subagent sessions do not generate recaps. Recaps are generated text and do not determine whether a task is complete or grant access to a session.

Visible conversations created by an agent receive recaps too, including spawned dashboard chats and conversations assigned to a sidebar group. Their parent-session link does not exclude them from recap generation; hidden background subagents remain excluded.

Recap generation honors the session's assigned human owner's model policy, or its authenticated profile creator's policy when no human owner is assigned. Denying or revoking that policy stops new provider calls, including retries and fallbacks; the Gateway logs the reason and keeps the previous recap. Refreshes use the session owner's policy even when another viewer requests them. Assigning a task to an agent or the system does not remove its authenticated creator's policy. Sessions without an assigned human owner or authenticated profile creator retain Gateway service authority. To stop all recap generation for an agent, disable its utility routing with `utilityModel: ""`; this also disables its other utility routing. Session access still controls who can read recaps or request refreshes. See [operator model policy](/gateway/operator-scopes#named-operator-roles).

The oversized-message notice applies only to omitted user or assistant messages. Oversized tool results, including screenshots, do not trigger it. Older cached notices remain visible until the next recap refresh, which clears screenshot-only notices while retaining notices for earlier oversized conversation messages. Legacy omission flags are rechecked once and marked with the current cache revision. Correcting an otherwise current recap does not call the model.

To find an older archived conversation, choose **Last 90 days** and **All sessions**, then enter its name or label in the search field. This metadata search includes archived sessions and applies across the complete caller-visible store before the 100-result window. Narrow the query if results are truncated. Open an archived match to read its retained history, then select **Unarchive** to continue the same conversation.

The Run inspector shows the retained trust domain, ingress, invoker, represented subject, sponsor, agent definition and principal, runtime instance, applicable grants, assurance evidence, lineage, and a bounded decision-receipt list. Every fact has a text evidence state. **Absent** means the owning boundary explicitly recorded no value; **unattributed** means a supported path had no usable invoker; **unknown** means expected evidence is missing or unreadable; and **unsupported** means the path has no Phase 0 evidence contract. Color is supplemental only.

Select a receipt to see the Gateway's bounded safe-display projection: structural action and outcome fields, evidence limits, and verified display provenance. Fixed core summaries and next steps appear only when the Gateway knows the producer contract from the owning call path. Generic or otherwise unverified receipts show a structural `unknown` classification and omit their summary, remediation, and self-asserted owner metadata. Activity consumes the safe result directly: it performs no UI-side inference, post-receive stripping, or raw-receipt fallback. **Enforced** means the recorded owner changed the outcome after validating the exact context, execution, and run tuple. **Attribution only** records what happened without claiming authorization. **Unsupported** means that observation has no Phase 0 enforcement contract. The inspector displays these states as text badges as well as color and never infers a reason from another field.

Receipt requests are limited to 50 records. **Load more receipts** follows the Gateway's opaque cursor and keeps earlier pages visible. A later-page error does not discard receipts already shown. Each receipt link adds `receipt=<opaque-display-selector>` and, for a later page, `decision=<opaque-cursor>` to the selected run or execution URL. The Gateway-owned selector chooses the projected display row without exposing the stored receipt identifier in the URL or as page text. Reloading that link requests the same bounded page and selects the same projected row. An expired or invalid page cursor is an explicit inspection error; choose **Restart inspection** to keep the selected run or execution and restart from the first page.

Approval and message-delivery links use the `approval-decision:` and `message-decision:` selector namespaces. The owner query mints each selector from its row metadata in the same snapshot as the displayed receipt; private receipt, resolution, and event identifiers never become URL parameters.

Run inspection requires `operator.read` and a Gateway that advertises `audit.run.inspect`. Execution identity collection is off by default; enable `logging.audit.executionIdentity`, restart the Gateway, and record a new run when you need this evidence. Retained contexts are limited to 30 days and 100,000 rows. A known run can therefore report unavailable or expired identity evidence, and a run reference can be ambiguous when it correlates more than one execution. The UI does not guess between executions: choose a returned candidate to navigate to `/activity?view=run&execution=<percent-encoded-execution-id>` and query that exact execution.

The audit ledger is best-effort operational evidence, not a lossless compliance archive. A missing or expired record does not prove that a run or action did not occur. The inspector never displays prompt or message text, command bodies, arguments, file paths, credentials, environment values, raw source identifiers, or arbitrary plugin data. See [Audit history](/gateway/audit) for collection, privacy, retention, and CLI inspection details.

## Meetings page

Open **Pages → Meetings** to read saved meeting notes at `/meetings`. Use its
pin button in Pages, or drag it into the rail, to create a personal shortcut.
Meetings is not a default pinned item.
Meeting transcripts are separate from agent chat-history search in **Sessions**.

Each page contains up to 50 meetings, grouped by local day with newest first.
Rows show participant previews, duration, an overview when available, and distinct
**In progress** and **No speech captured** states. Search by title or session/source ID, then
select a meeting. Existing `/meetings?selector=...` links open **Summary** by default,
including while capture is active. Meeting URLs are not searched. Open **Filters** for
provider, account, agent, and date controls; the disclosure opens automatically
when those filters are active. Provider, account, and agent IDs match
exactly. Date filters use UTC session start times, with an inclusive lower bound
and exclusive upper bound. **Next page** continues the ordered results;
**First page**, a filter change, or **Refresh** starts a new pagination pass.
When results span multiple pages, returning from a meeting you opened after
scrolling takes you back to that meeting if it is still on the same page.
The reader opens **Summary** for both active and completed meetings. Select
**Transcript** to read timestamped speech. An explicitly selected tab stays selected,
including when capture ends. A URL with a transcript search and no explicit tab
opens **Transcript**. Timestamped speaker text appears alongside the list on desktop
or in a single column on mobile. Its URL preserves the selected meeting and tab.

While the page is visible and connected, the library and active meeting refresh
automatically every three seconds. **Live capture** shows elapsed time; an empty
active transcript says **Waiting for speech**. Updates show saved speech, so
provider capture and transcription can add latency. Background reads preserve
filter drafts, the current transcript page, and loaded history without a loading
flash. The reader automatically loads every page and retains earlier text. Hidden tabs pause
automatic reads and catch up when visible again. Completed meetings refresh less
frequently once notes are available; a meeting without notes keeps checking for
the stored summary after capture stops.

Active captures generate a summary about every five minutes when new speech has
been saved, using the owning agent's utility model. Summary jobs do not overlap;
quiet periods keep the existing notes. The configured primary model and then
text heuristics provide fallback notes when needed. **Summary so far** marks
interim notes and shows when they were generated. Capture continues during
summary generation, and stopping the meeting saves a fresh final summary.

**Search within this transcript** searches the full stored transcript in bounded
server pages that load automatically until the complete transcript or all matches
are visible. **Summary** renders the stored Markdown
notes with the transcript section kept in the separate **Transcript** tab, and labels model-generated or
heuristic provenance when available. Opening a meeting with speech but no saved
summary automatically requests generation for operators with write access. A
generating state remains visible until notes arrive; failures offer a retry.
Missing summaries and empty transcripts have distinct empty states.
Saved summaries load independently of speech pages. If a transcript page exceeds
its transfer limit, you can still read the saved notes and download an export
within the export limit below.

**Download Markdown** downloads the transcript and any stored summary;
**Download JSONL** downloads the reader's public utterance projection, including
full text, sequence, utterance and speaker identity, source timestamps, and
finality when available. Provider-private metadata and local filesystem paths
are excluded; local CLI exports retain their existing raw format. Browser exports are limited to
4 MiB and fail visibly rather than downloading a partial file. For larger exports,
use the [Transcripts CLI](/cli/transcripts). Archive access requires `operator.read`
or its write/admin implication and a profile allowed to read the shared archive;
an agent filter does not bypass that restriction.

If a library read or download reports denied access, the browser clears its
cached library and reader pages. **Retry** keeps those notes hidden until a fresh
authorized response arrives and starts the reader from its first page, whether
**Summary** or **Transcript** is selected. Temporary network errors alone do not remove already loaded reader pages. Files already
downloaded remain yours.

Configure capture in **Settings → Communications → Meeting capture**, which also
links back to the library. When opened from Meetings, **Back to app** returns to
the same meeting and library filters. Administrators can change the existing
`transcripts.enabled` setting and add, edit, or remove `transcripts.autoStart`
sources. Edits preserve account and source locators, titles, and custom session
IDs through the shared config draft. Form changes auto-save through the standard
Settings coordinator, including validation and conflict handling. If a restart
interrupts a pending draft, the footer shows **Autosave paused after reconnect**;
review the retained draft and select **Save** to submit it on the new connection.
**Messages** remains the default Communications section. The full transcript schema editor
is available under **Meeting capture → Advanced settings**.

Title-only edits keep the current capture running and apply the new title to
future captures; current and saved notes are not renamed. Continuous capture
supports an optional custom session ID. Leave it empty for generated IDs and
avoid reusing IDs from the same day, which can collide with existing archive
entries. Occupancy mode chooses session IDs automatically and ignores the custom
ID field. The editor disables that field in occupancy mode while preserving its
saved value. Health distinguishes startup retries from capture attempts that
cannot safely retry. See [capture configuration](/cli/transcripts#configuration).

Enabled plugin manifests with explicit auto-start setup metadata are offered for
new sources even before runtime loads. An observed runtime `canStart: false`
prevents new setup. The manifest declares which
locator fields are supported and required. Existing entries remain editable
without losing fields when metadata is unavailable. Providers that only attach
to an already-active meeting bot are not offered as boot auto-start sources.

Capture is opt-in for voice channels: joining voice does not record, and recording
participants does not grant command or agent permissions. **Enabled** permits
capture; **Armed** reports a registered subscription, not confirmed recording.
**Not active** and **Unknown** remain distinct. Configured URL sources remain
unknown when the retained sanitized URL cannot prove the original invitation
identity. Saved utterance counts come from
durable rows. The latest saved transcript is the most recently updated session
containing utterances, not an exact last-ingestion ordering. Source speech times
are labeled explicitly; ingestion timestamps are not recorded. Continuous sources may span several room occupations. With occupancy mode
enabled, capture saves notes when the room empties and may continue a recently
stopped capture from the same source and agent within ten minutes when its stored
ID origin is known to be generated. A supplied or unknown origin starts a fresh
capture, leaving the existing notes unchanged.
Speech-to-text may use your configured provider and incur provider usage. The UI
does not play raw audio, generate summaries on demand, or delete transcripts.

Meetings reads the same shared SQLite records as `openclaw transcripts`.
Discord voice and the Google Meet, Microsoft Teams, and Zoom meeting plugins
populate this store. See the [Transcripts CLI](/cli/transcripts) for capture setup,
agent reads, and exports.

<a id="feature-and-rpc-reference" />

## Settings pages and RPCs

Settings navigation starts with Ask OpenClaw, then **Preferences** (Profile,
Appearance, Notifications), **Connections** (Gateway, Channels, Communications,
Talk, Devices), **Agents & Tools** (Agents, Labs, Models, MCP, Memory,
Automation), **Privacy & security** (Security, Secrets, Approvals), and
**System** (Infrastructure, Advanced, Debug, Logs, About).

| Page           | What it does                                                                                                                                                                                                                       | Gateway RPCs                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Profile        | Default agent identity, your editable profile and verified sign-in identity, Git co-author consent, and GitHub accounts for you, the shared agent account, and each agent. **Usage statistics** opens Usage.                       |                                                                      |
| Gateway        | This browser's Gateway URL, **Gateway secret**, and default session key, plus the latest handshake snapshot. See [Gateway connection](#gateway-connection).                                                                        |                                                                      |
| Channels       | Built-in and plugin channel status, QR login, and per-channel config. Cards refresh when the Gateway accepts a config change.                                                                                                      | `channels.status`, `web.login.*`, `config.patch`                     |
| Devices        | Paired devices, nodes, and live presence in one inventory, with the Gateway host first. See [Devices](#devices).                                                                                                                   | `device.pair.*`, `node.list`, `node.pair.*`, `system-presence`       |
| Agents         | `/settings/agents`: **Agent defaults** plus per-agent tabs (Overview, Files, Tools, Skills, Channels, Automations, Memory). See [Agents](#agents).                                                                                 | `agents.update`                                                      |
| Models         | `/settings/model-providers`: model defaults and provider connections. See [Models](#models).                                                                                                                                       | `models.authStatus`, `models.list`, `usage.status`, `sessions.usage` |
| Memory         | Per-agent dreaming status, enable/disable, and Dream Diary. With the `memory-wiki` plugin, **Imported Insights** and **Memory Wiki** tabs browse imported chats and the compiled wiki.                                             | `doctor.memory.status`, `doctor.memory.dreamDiary`, `wiki.*`         |
| Import Memory  | `/memory-import`: preview and copy Claude Code, Codex, or Hermes memory into an agent workspace. See [Import agent memory](#import-agent-memory).                                                                                  | `migrations.memory.plan`, `migrations.memory.apply`                  |
| Plugins        | Installed inventory, curated store, ClawHub search, install/remove, enable/disable. See [Manage plugins](#manage-plugins).                                                                                                         | `plugins.*`                                                          |
| Skills         | Browse ClawHub by category or **All**; **Installed** shows your skills. Status, enable/disable, install, and API key updates.                                                                                                      | `skills.*`                                                           |
| MCP            | Server rows with add/enable/disable/remove and the scoped `mcp` config editor. See [MCP page](#mcp-page).                                                                                                                          | config methods                                                       |
| Secrets        | `/settings/secrets`: team-scoped secret and environment entries. Secret values are never returned after saving; **Bulk Add** accepts quoted multiline dotenv values.                                                               | `secrets.store.*`                                                    |
| Approvals      | Newest-first, 30-day history of resolved exec, plugin, and system-agent requests, with decision, reason, session, and resolver.                                                                                                    |                                                                      |
| Exec approvals | Gateway or node allowlists and ask policy for `exec host=gateway/node`.                                                                                                                                                            | `exec.approvals.*`                                                   |
| Security       | Gateway auth, exec policy, browser enablement, tool profile, device auth, and mobile pairing, above the `security`/`approvals` schema sections.                                                                                    |                                                                      |
| Notifications  | Browser web-push status, subscribe/unsubscribe, and a test send.                                                                                                                                                                   |                                                                      |
| Labs           | Advisor, Code Mode, Tool Search for all models, Host Desktop, and Cloud Worker Desktop. Code Mode defaults off; enabling it writes `tools.codeMode.enabled: "auto"`. Advisor defaults off. Changes save without a Gateway restart. | `config.patch`                                                       |
| Advanced       | Every config section without a curated home, plus the raw JSON5 editor. **Advanced → Setup** edits discovery access and app recommendation consent. **Channel settings** shows one channel at a time.                              | `config.get`, `config.set`, `config.apply`                           |
| Debug          | Status, health, and model snapshots, live command lanes and heartbeat, event log (up to 250 raw events while open), and manual RPC calls.                                                                                          |                                                                      |
| Logs           | Live tail of Gateway file logs with filter and export. A truncation notice stays while records are skipped.                                                                                                                        | `logs.tail`                                                          |
| Updates        | Package or git update plus restart, then version check after reconnect. See [Updates](#updates).                                                                                                                                   | `update.run`, `update.status`                                        |

Swarm and tool-loop detection live in **Settings → Agent Defaults → Tools**. CLI
agents live in **Settings → Infrastructure → Gateway**. Message audit metadata
lives in **Settings → Advanced → Logging**, off by default; restart the Gateway
after changing it. Lean local-model mode is under **Settings → Agent Defaults →
Agents**.

<a id="config" />

### Configuration writes

Settings edit `~/.openclaw/openclaw.json`. Forms come from `config.schema` /
`config.schema.lookup`, including plugin and channel schemas. The raw JSON
editor is available only when the snapshot can round-trip safely; otherwise
Settings forces Form mode. **Reset to saved** keeps the raw-authored formatting,
comments, and `$include` layout.

- Writes (`config.set`, `config.apply`, `config.patch`) carry a base-hash guard
  against concurrent edits, and reject unresolved active SecretRefs in the
  submitted payload before writing.
- `config.apply` validates, writes, and restarts. Sessions working at graceful
  shutdown receive the standard resume input.
- A save rejected by validation shows **Settings not applied** with the
  Gateway's reason; your draft stays editable.
- Concrete secrets stay masked. Structured SecretRef values render read-only.
  In plugin-declared credential fields, administrators can reveal a saved
  literal for the selected field (`plugins.credentials.inspect`); this does not
  resolve secret references or environment values.
- Custom map keys such as `constructor`, `prototype`, and `__proto__` remain
  editable.

### Devices

Paired rows show connection status, roles, tokens, capabilities, and commands.
**Actions** copies the device ID, edits its alias (up to 64 characters), removes
the pairing (`node.pair.remove`, `device.pair.remove`), or approves/rejects a
node re-approval (`node.pair.approve`/`reject`). Pairing requests keep
**Approve** and **Reject**; **Pending approval** shows your saved alias only when
the device ID and public key match. Duplicate pairings collapse into a group,
and **Clean up N stale** removes confirmed offline auto-approved duplicates.

Resource meters show Gateway host load, memory, disk, and uptime from
`system.info`, and node meters when a node reports `hostStats`. **Desktop** opens
that machine in a standalone desktop window when the Gateway reports a desktop
environment. On a Mac, toggle **Settings → This Mac → Capabilities → Desktop
sharing**. CLI nodes use `desktop.host.enabled` and need a restart. Approve a
pending re-approval from the row's **Actions** menu or with
`openclaw nodes approve <requestId>`. The node needs macOS Screen Sharing or an
authenticated loopback VNC server.

### Agents

The Overview tab edits display name, emoji, and avatar image, saved through
`agents.update` and mirrored to the workspace `IDENTITY.md`; configured values
take precedence over manual edits to those fields. **Model selection** inherits
or overrides the default model, effort, and speed; **More settings** holds the
fallback, subagent, utility, utility fallback, and decision models. **Edit
fallback chain** shows chosen models as removable chips; type to filter, Enter
to add, or choose **Add** (or press comma) to keep an unlisted
`provider/model` reference. The Tools tab shows the agent's GitHub account
read-only; change accounts in **Profile → GitHub accounts**.

### Models

**Defaults for all agents** holds the model, utility model, subagent model,
fallback, thinking, and fast-mode controls. **Provider access** shows the
selected Settings agent's providers. **Connect provider** opens a searchable
provider dialog; saving credentials does not change the active model, and its
**On this Gateway** option reuses setup discovery. Activation waits for the
Gateway to apply the configuration and says when a restart is required; then use
**Try again** or **Verify & use selected model**.

Each provider shows its auth state, available models, live plan, quota, and
billing data, and local session spend for the last 30 days. **Refresh** in
**Settings → Models → Providers** updates credentials, then provider inventory;
**Retry** requests discovery again after a failure. Administrators can
**Rename** an editable saved account; leave the field blank to restore its
default label.
