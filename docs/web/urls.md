---
summary: "Control UI routes, focus presentations, stable session links, and connection handoff parameters"
read_when:
  - You need to bookmark or share a Control UI session
  - You need to publish or revoke a world-readable session transcript
  - You run the Control UI behind a login proxy and need social previews to unfurl
  - You are adding or changing a Control UI route
  - You need a terminal, desktop, approval, onboarding, or remote Gateway URL
title: "Control UI URLs"
---

The Control UI uses readable paths for pages and session links. A configured `gateway.controlUi.basePath` prefixes every path below: `/chat/main` becomes `/openclaw/chat/main` when the base path is `/openclaw`. URLs never authorize access; normal Gateway authentication and session visibility apply.

## Session and dashboard URLs

**Copy link** in the session menu uses `gateway.publicOrigin` and the base path when configured. Otherwise it uses the connected Gateway's address, so a link copied over an SSH tunnel works only through that tunnel. Through OpenClaw ID remote access, it uses an address that only members can open. Copied links contain no credentials. Recipients need Gateway access unless the thread has [public access](/web/urls#public-session-transcripts).

Chat and dashboard views share one path format:

```text
/<namespace>/<agentId>
/<namespace>/<agentId>/<sessionRef>
/<namespace>/<agentId>/<restSegment>/<restSegment>...
```

`<namespace>` is `/chat` or `/dashboard`. The first form opens the agent's main session. The others encode one session key:

| Session key                        | Path                                                                  | Form                                                      |
| ---------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| `agent:main:main`                  | `/chat/main`                                                          | Main session                                              |
| Ends in a UUID, not Incognito      | `/chat/main/deploy-monitor-6db92d48`                                  | Short id with an optional display-name slug               |
| `agent:main:telegram:12345`        | `/chat/main/telegram/12345`                                           | Literal: one URL-encoded segment per colon-separated part |
| `agent:main:cron:nightly:run:8821` | `/chat/main/cron/nightly/run/8821`                                    | Literal                                                   |
| Incognito                          | `/chat/main/dashboard/incognito-12345678-90ab-cdef-1234-567890abcdef` | Always literal, even when the key ends in a UUID          |
| `agent:main:release-deadbeef`      | `/chat/main/~key/release-deadbeef`                                    | Literal that could be mistaken for a short id             |

- **Short ids** are the first 8 to 32 lowercase hexadecimal characters of the key's trailing UUID, without dashes. The Control UI generates all 32.
- **Literal escapes:** segments equal to `.` or `..` become `~dot` and `~dotdot`; a leading `~` is doubled.
- **Reserved single segments** `main`, `global`, `boot`, and `sessions` are always literal. The key `agent:research:global` uses `/chat/research/~key/global`.
- **`session.mainKey`** does not affect URLs.
- **Incognito links** require administrator access and work until the Gateway restarts.
- **`?dashboard=expanded`** on a chat link opens with the dashboard as the main view. **Restore split** brings the side panel back.
- **`?draft=<text>`** fills the composer once on chat and dashboard paths.

Opening `/` or `/chat` restores the browser's last session, or else the agent's main session. If you cannot open that one, it opens **New Session**.

To continue a link in the terminal or a coding harness, see [Session synchronization and attachment](/concepts/session-attachment).

### Stability contract

These parts are stable: the `/chat` and `/dashboard` namespaces, the agent id with the UUID short id, and the short-versus-literal rules above.

- Renaming a session, or its agent's display name, does not break a link. Moving a session to another agent does; copy its current link.
- The agent segment scopes the lookup. Changing it can select a different session or none.
- The slug is decorative. If several sessions match a short id, the UI shows the matches; use a longer prefix.

If an old short-id link shows **Session not found**, reopen the session from the sidebar.

Older `/chat?session=<sessionKey>` links still open and are rewritten to the standard path; `?face=dashboard` selects `/dashboard`. Do not create new links in that form. On `/sessions`, `?session=` expands a row instead.

### Native catalog links

Native catalog threads use the agent path with URL-encoded query values, under `/chat` or `/dashboard`:

```text
/chat/<agentId>?catalog=<catalogId>&host=<hostId>&thread=<threadId>
```

Continuing the thread opens a new OpenClaw session link.

## Social previews

Use **Advanced → Copy details → Preview link** in a session's menu to share a link with an OpenClaw social card. It opens a small public page with **Open dashboard** or **Open session**, which lead to the normal authenticated view. For example, `/share/dashboard/main/deploy-monitor-6db92d48` previews `/dashboard/main/deploy-monitor-6db92d48`.

The card shows generic OpenClaw branding: an image at `/share/card.png` and a silent five-second video at `/share/preview-v1.mp4`. It never shows the session's title or content, or whether the target exists. The link itself still contains the session route.

### Animated cards and platform support

Each platform decides whether to play the video. X shows a still image. Platforms cache previews, so existing posts can keep the old artwork.

### Behind a login proxy

Link crawlers cannot sign in to your proxy.

1. Allow anonymous `GET` and `HEAD` requests **only** to `/share/*` under the base path, for example `/openclaw/share/*`. Keep the dashboard, WebSocket, bootstrap, API, and other routes protected. Do not grant crawlers authenticated access by User-Agent.
2. On Cloudflare Access, use a separate application with a Bypass policy for that path. See [application path rules](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/).
3. Set `gateway.publicOrigin` to your external origin. Previews ignore forwarded headers.
4. Verify that the preview URL, `/share/card.png`, and `/share/preview-v1.mp4` (`Content-Type: video/mp4`) return `200` without cookies, and that opening the dashboard still requires login.

If a chat app shows the login page or no image, check for proxy redirects on these requests.

## Public session transcripts

<Warning>
Publishing exposes the existing **and future** conversation. Included text is not secret-masked. Review the conversation for credentials and other sensitive content first.
</Warning>

A saved, non-Incognito session's creator or a Gateway admin can open **Session sharing → Public access → Enable public access**. Assigning another owner does not transfer this right. **Copy public link** copies the normal thread URL, and the chat header shows **Public** while access is on. See [Multi-user mode](/concepts/multi-user#world-readable-session-links).

| Content                                                                 | Shown to the public                                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| User and assistant text, including progress updates                     | Yes, with Markdown and code-copy controls                                               |
| Tool calls                                                              | Tool names and short command, path, or query summaries. Result text stays private       |
| Images (PNG, JPEG, GIF, WebP), including tool results                   | Yes, size-capped                                                                        |
| Other attachments                                                       | Filename only, no download                                                              |
| Inline widgets visible in the conversation                              | Yes, in sandboxed frames with scripts, restricted network access, and no Gateway access |
| Other `[embed ...]` content                                             | A plain link. Embeds of other Gateway pages are omitted                                 |
| Sent-message receipts (messages sent to other chats)                    | No (text, recipients, and filenames stay visible only to signed-in readers)             |
| Pinned dashboard widgets, reasoning, hidden messages, internal metadata | No                                                                                      |

Public readers cannot send messages, invoke tools, or open private dashboards.

**Signing in.** A visitor sees **Log in**, which returns to the same thread with that person's existing permissions. A signed-in person without private access can still read the public version. Operators who are already signed in continue into the Control UI. Private and missing threads show visitors the same unavailable page.

**Reading.** The page updates about every 15 seconds. **Older messages** opens earlier pages, and **Back to latest** returns.

**Preview card.** The card shows the session title and first public request, or change counts and PR details when available. A cached card can stay visible for five minutes after you revoke access. A [published-session card plugin](/plugins/sdk-overview/events-and-hooks#published-session-cards) can add a video.

### Public session card appearance

The card shows the agent's name as text on a dark background, never its private avatar. Customize it in `agents.entries.<agentId>.publicCard`:

| Key               | Value                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backgroundColor` | A solid `#RRGGBB` color. Text switches between black and white for contrast.                                                                          |
| `artwork`         | A base64 PNG data URI, up to 256 KiB and 2048 pixels per side, shown in the lower right. Not a path or URL. Use only artwork you want to make public. |

```json5
{
  agents: {
    entries: {
      research: {
        identity: { name: "Scout" },
        publicCard: { backgroundColor: "#173452" },
      },
    },
  },
}
```

To create the `artwork` value:

```sh
node -e 'console.log("data:image/png;base64," + require("node:fs").readFileSync("card.png", "base64"))'
```

### Revocation and older links

- **Disable public access** stops anonymous reads at the normal URL. Re-enabling makes the same URL readable again. It cannot recall copies readers already downloaded.
- `/new`, `/reset`, and `sessions.reset` end publication until you enable it again. Automatic daily and idle rollovers keep it.
- Replacing, forking, or deleting a session does not transfer its publication.
- Older `/share/session` token links stop working after you disable access. Re-enabling does not revive them.

### Login-proxy deployment

1. Update the Gateway before changing the proxy.
2. Allow anonymous requests to `/chat/*` and `/share/*` under the base path.
3. Keep the root application, WebSocket, bootstrap, APIs, media, dashboards, settings, and the `/__openclaw__/session-entry` login handoff behind authentication. Do not bypass the whole host or the `__openclaw__` namespace.
4. Set `gateway.publicOrigin` to the external HTTPS origin, and make the trusted proxy overwrite `X-Forwarded-Proto` with the external scheme.
5. Verify without cookies that public threads and the share card open, private threads reveal nothing, login returns to the same thread, and protected routes still require authentication.

On non-secure ingress, public transcripts are unavailable, except on loopback HTTP.

### Reader capacity

| Limit                                | Value                       |
| ------------------------------------ | --------------------------- |
| Requests per minute, one client      | 120                         |
| Requests per minute, one publication | 240                         |
| Page builds at once                  | 8, or 2 for one publication |
| Queued builds                        | 32                          |

You cannot change these limits. Overload returns `503` with `Retry-After`.

## Person activity URLs

Open a person's recent sessions with an Activity link:

```text
/activity/ada-12345678abcd
/activity/ada-12345678abcd?time=30d&q=release
```

The name is decorative. The id is the first 8 to 32 hexadecimal characters of the profile UUID, or the full UUID. If it matches several profiles, use a longer one. Older `/activity?person=<profile-id>` links still work.

## Terminal URLs

```text
/terminal
/terminal/<terminalSessionId>
/terminal?catalog=<catalogId>&host=<hostId>&thread=<threadId>
```

| Form          | Opens                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `/terminal`   | The default restore or picker view.                                                                                               |
| Session ID    | The session returned by `sessions.catalog.startTerminal` or `terminal.open`. Takes precedence over a catalog query.               |
| Catalog query | The native CLI thread, with the same values as [native catalog links](#native-catalog-links). Encode them with `URLSearchParams`. |

Leaving the page keeps the terminal running for reattachment, within the [terminal session lifecycle](/web/control-ui/panels#operator-terminal). `/focus/terminal` shows the same terminal without the sidebar. Both need `gateway.terminal.enabled` and an `operator.admin` connection.

## Focus presentation routes

A focus route shows one surface without the sidebar and application chrome. It does not enter browser fullscreen. Insert `/focus` right after the base path:

```text
/focus/dashboard/<agentId>
/focus/dashboard/<agentId>/<sessionRef...>
/openclaw/focus/dashboard/demo/daily-summary-4d5e6f70

/focus/terminal

/focus/desktop
/focus/desktop/source/<encodedSource>
/focus/desktop/session/<encodedExactSessionKey>
/focus/desktop/control
/focus/desktop/control/source/<encodedSource>
/focus/desktop/control/session/<encodedExactSessionKey>
```

Encode desktop source and session-key values with `encodeURIComponent`. `control` requests initial control; it does not grant it. Each target keeps the authentication, permission, and capability checks of its normal surface. Do not put credentials in these URLs.

The older `/?view=terminal` form still redirects to `/focus/terminal`. The old desktop and dashboard query forms do not work.

## Beam share URLs

[Beam](/plugins/beam) uploads return a share path such as `/beam/fix-the-upload-flow-0123456789ab`. It opens the read-only transcript in chat under the default agent and requires normal Gateway authentication.

The title is decorative. The id is the first 12 to 32 characters of the Beam id. If it matches several transcripts, use a longer one.

## Route table

Application routes, with the parameters each accepts. A dash means none.

| Page            | Primary path                                   | Aliases                   | Parameters or dynamic forms                                                                                                                                                                                  |
| --------------- | ---------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Activity        | `/activity`                                    | -                         | `?view=run&run=<run-id>`, `?view=run&execution=<execution-id>`                                                                                                                                               |
| Agents          | `/settings/agents`                             | -                         | `/settings/agents/<agentId>[/<panel>]`; panels: `overview\|files\|tools\|skills\|channels\|cron\|memory`                                                                                                     |
| Apps            | `/apps`                                        | -                         | -                                                                                                                                                                                                            |
| Ask OpenClaw    | `/custodian`                                   | -                         | `?intent=new-agent`, `?onboarding=1`                                                                                                                                                                         |
| Automations     | `/automations`                                 | `/cron`                   | `?job=<jobId>`, `?job=<jobId>&run=<runId>`                                                                                                                                                                   |
| Beam transcript | `/beam/<title>-<beam-id>`                      | `/beam/<beam-id>`         | Optional title slug and 12-32 lowercase hexadecimal id characters                                                                                                                                            |
| Chat            | `/chat`                                        | -                         | [Session forms](#session-and-dashboard-urls); `?draft=<text>`                                                                                                                                                |
| Dashboard       | `/dashboard`                                   | -                         | [Session forms](#session-and-dashboard-urls); `?draft=<text>`                                                                                                                                                |
| Dashboards      | `/dashboards`                                  | -                         | -                                                                                                                                                                                                            |
| Debug           | `/debug`                                       | -                         | -                                                                                                                                                                                                            |
| Import memory   | `/memory-import`                               | `/settings/memory-import` | -                                                                                                                                                                                                            |
| Legacy General  | `/settings/general`                            | `/config`                 | Redirects to Appearance → Language                                                                                                                                                                           |
| Logs            | `/logs`                                        | -                         | -                                                                                                                                                                                                            |
| Meetings        | `/meetings`                                    | -                         | -                                                                                                                                                                                                            |
| Memory          | `/settings/memory`                             | `/settings/memory/dreams` | `/settings/memory/memories\|settings`                                                                                                                                                                        |
| Model setup     | `/settings/model-setup`                        | `/model-setup`            | Redirects to Models                                                                                                                                                                                          |
| Models          | `/settings/model-providers`                    | `/model-providers`        | `?firstRun=1`, `?connect=1`                                                                                                                                                                                  |
| New session     | `/new`                                         | -                         | `?agent=<agentId>`, `?catalog=<catalogId>`                                                                                                                                                                   |
| Person activity | `/activity/<name>-<profile-id>`                | -                         | Optional name slug and 8-32 lowercase hexadecimal id characters                                                                                                                                              |
| Plugin settings | `/settings/plugins`                            | -                         | `?tab=advanced`, `/settings/plugins/<pluginId>`                                                                                                                                                              |
| Plugin tab host | `/<slug>` when advertised; `/plugin` otherwise | -                         | Generic host: `?plugin=<pluginId>&id=<tabId>`; tab parameters: `?p.<key>=<value>`                                                                                                                            |
| Plugins         | `/plugins`                                     | -                         | `/plugins/<catalogId>`                                                                                                                                                                                       |
| Portals         | `/portals`                                     | -                         | -                                                                                                                                                                                                            |
| Projects        | `/projects`                                    | -                         | -                                                                                                                                                                                                            |
| Remote access   | `/access`                                      | -                         | `?member=<accountId>`, `?member=<accountId>&device=<peerKey>`, `?request=<member\|node>:<inviteId>`; v2 only: `?device=<peerKey>`, `?invite=<inviteId>`, `?node=<peerKey>`, `?view=<add\|invite\|kit\|help>` |
| Sessions        | `/sessions`                                    | `/settings/sessions`      | `?session=<sessionKey>`, `?status=archived\|all`                                                                                                                                                             |
| Skill settings  | `/settings/skills`                             | -                         | `/settings/skills/<skillKey>`                                                                                                                                                                                |
| Skill Workshop  | `/skills/workshop`                             | -                         | -                                                                                                                                                                                                            |
| Skills          | `/skills`                                      | -                         | `/skills/installed/<skillKey>`, `/skills/clawhub/<ref>`                                                                                                                                                      |
| Systems         | `/systems`                                     | -                         | -                                                                                                                                                                                                            |
| Templates       | `/templates`                                   | -                         | `/templates/packages/<encoded-package>`. On by default; can be turned off in config                                                                                                                          |
| Terminal        | `/terminal`                                    | -                         | [Terminal URLs](#terminal-urls)                                                                                                                                                                              |
| Usage           | `/usage`                                       | -                         | -                                                                                                                                                                                                            |
| Workboard       | `/workboard`                                   | -                         | `/workboard/<boardId>`                                                                                                                                                                                       |
| Worktrees       | `/worktrees`                                   | `/settings/worktrees`     | -                                                                                                                                                                                                            |

Other settings pages. Pages backed by configuration accept [setting links](#setting-links):

| Page                 | Primary path                   | Alias             |
| -------------------- | ------------------------------ | ----------------- |
| About                | `/settings/about`              | -                 |
| Advanced             | `/settings/advanced`           | -                 |
| Agent defaults       | `/settings/ai-agents`          | `/ai-agents`      |
| Appearance           | `/settings/appearance`         | `/appearance`     |
| Approvals            | `/settings/approvals`          | -                 |
| Automation settings  | `/settings/automation`         | `/automation`     |
| Channels             | `/settings/channels`           | `/channels`       |
| Cloud environments   | `/settings/cloud-workers`      | -                 |
| Communications       | `/settings/communications`     | `/communications` |
| Connection           | `/settings/connection`         | -                 |
| Devices              | `/settings/devices`            | `/nodes`          |
| Infrastructure       | `/settings/infrastructure`     | `/infrastructure` |
| Labs                 | `/settings/labs`               | -                 |
| Lobsterdex           | `/settings/lobsterdex`         | `/lobsterdex`     |
| MCP                  | `/settings/mcp`                | `/mcp`            |
| Notifications        | `/settings/notifications`      | -                 |
| Profile              | `/settings/profile`            | `/profile`        |
| Roles                | `/settings/roles`              | -                 |
| Search               | `/settings/search`             | -                 |
| Secrets              | `/settings/secrets`            | -                 |
| Security             | `/settings/security`           | -                 |
| Talk                 | `/settings/talk`               | -                 |
| This Mac             | `/settings/device`             | -                 |
| This Mac permissions | `/settings/device/permissions` | -                 |
| Updates              | `/settings/updates`            | -                 |

On Models, `?firstRun=1` opens first-run setup and `?connect=1` opens the connection dialog. An unknown plugin tab opens chat.

### Setting links

Settings pages accept `?section=<section>`, `?advanced=1`, and `#<setting-id>`. A setting ID is its config path. The link opens and highlights the setting without changing it.

| Link                                                              | Opens                                                                                   |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/settings/infrastructure#gateway.publicOrigin`                   | The public origin setting                                                               |
| `/settings/mcp#mcp.servers.docs.command`                          | The Command row for the MCP server `docs`                                               |
| `/settings/mcp#mcp.servers["docs.command"].command`               | The Command row for a server name that contains a dot                                   |
| `/settings/model-providers#agents.defaults.model.fallbacks`       | The default fallback model                                                              |
| `/settings/agents/<agent-id>#agent.model.fallbacks`               | One agent's fallbacks                                                                   |
| `/settings/cloud-workers#cloudWorkersPage.profile.ttl`            | **Max lifetime** in the current profile draft, or in a new unsaved **Add profile** form |
| `/settings/channels?channel=<channel-id>`                         | That channel's detail                                                                   |
| `/settings/channels?channel=whatsapp#plugin.whatsapp.linkedPhone` | WhatsApp's linked phone. Plugins declare their own setting IDs                          |

### Older links

`/settings/general` and `/config` redirect to `/settings/appearance?section=__appearance__#settings-language`, or to the Models behavior section for `#settings-general-model`.

These links still open:

| Older link                                                         | Current destination                                   |
| ------------------------------------------------------------------ | ----------------------------------------------------- |
| Memory `?tab=memories\|settings`, `?tab=search`, `?section=memory` | The matching Memory path                              |
| Plugins `?tab=discover\|installed`, `/settings/plugins/discover`   | `/plugins` for `discover`; `installed` keeps its page |
| Agents `?agent=<agentId>`                                          | `/settings/agents/<agentId>`                          |

<a id="special-documents-and-startup-modes" />

## Other special documents and startup modes

- `/?onboarding=1` opens first-run onboarding.
- `/ask/<questionId>` opens a standalone question page.
- `/approve/<approvalId>`, or `<basePath>/approve/<approvalId>`, opens a standalone approval page. The id never authorizes the approval. Notification links can add `#gatewayUrl=<encoded-ws-url>` when the owning Gateway has `gateway.publicOrigin`; the [handoff](#remote-gateway-handoff) rules below apply.

Plugin HTTP routes can use `/focus` and `/focus/*`, but not the approval path. When the Control UI is disabled, the approval path returns `404`.

## Remote Gateway handoff

The Vite development UI can connect to a different Gateway:

```text
http://localhost:5173/?gatewayUrl=ws%3A%2F%2F<gateway-host>%3A18789
http://localhost:5173/?gatewayUrl=wss%3A%2F%2F<gateway-host>%3A18789#token=<gateway-token>
```

- URL-encode a full `ws://` or `wss://` value. Use `wss://` behind TLS.
- `gatewayUrl` works only in a top-level window. The UI saves it and removes it from the address bar.
- Provide the remote Gateway's token or password explicitly; the UI does not fall back to local configuration or environment credentials.
- Use `#token=`, not the older `?token=`. Fragments do not appear in HTTP logs or Referer headers.

## Related

- [Control UI](/web/control-ui)
- [Beam plugin](/plugins/beam)
- [Dashboard](/web/dashboard)
- [Session dashboards](/web/dashboards)
