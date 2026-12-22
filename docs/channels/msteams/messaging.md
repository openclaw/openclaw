---
summary: "Microsoft Teams session routing, reply style, attachments, and file sending"
read_when:
  - Choosing between threaded and top-level replies
  - Attachments arrive without content
  - Sending files into a group chat or channel
title: "Microsoft Teams message behavior"
sidebarTitle: "Message behavior"
---

How replies are routed and threaded, and how attachments and files move in and out of Teams.

## Routing and sessions

- Session keys follow the standard agent format (see [/concepts/session](/concepts/session)):
  - Direct messages share the main session (`agent:<agentId>:main`) by default.
  - Channel/group messages use conversation id:
    - `agent:<agentId>:msteams:channel:<conversationId>`
    - `agent:<agentId>:msteams:group:<conversationId>`

## Channel metadata

The message tool's `channel-list` action requires `teamId`. The `channel-info`
action requires both `teamId` and `channelId`. Use the Microsoft Teams team ID,
including when Slack is also configured; the shared `teamId` field accepts each
provider's ID format. These actions retain the configured Teams access rules.

## Graph actions

After the Teams action handler starts, pinning, unpinning, adding or removing
reactions, changing participants, and renaming conversations recheck their caller
before each Graph request. Cancellation during the handler's token preparation,
target authorization, or participant lookup stops its next request. Cancellation
does not undo a mutation Microsoft has already accepted. Existing account, target,
and owner/admin rules still apply; pinning and unpinning remain limited to chats.

## Acknowledgment reactions

Teams adds `messages.ackReaction` to an accepted message while the agent works when
`messages.ackReactionScope` admits it (default `group-mentions`). Teams has no
per-channel override and no identity-emoji fallback: leave `messages.ackReaction`
unset and Teams sends no acknowledgment. The reaction stays on the message after
the reply.

- The reaction is written through Microsoft Graph, which needs delegated auth
  (`channels.msteams.delegatedAuth`). It appears as the delegated user, not the bot.
- Channel messages and group chats are supported. Personal chats with a Bot
  Framework `a:` conversation id have no Graph target and are skipped.
- A failed reaction logs a warning and never blocks the reply.

## Reply style: threads vs posts

Teams has two channel UI styles over the same underlying data model:

| Style                    | Description                                               | Recommended `replyStyle` |
| ------------------------ | --------------------------------------------------------- | ------------------------ |
| **Posts** (classic)      | Messages appear as cards with threaded replies underneath | `thread` (default)       |
| **Threads** (Slack-like) | Messages flow linearly, more like Slack                   | `top-level`              |

**The problem:** the Teams API does not expose which UI style a channel uses. If you use the wrong `replyStyle`:

- `thread` in a Threads-style channel → replies appear nested awkwardly.
- `top-level` in a Posts-style channel → replies appear as separate top-level posts instead of in-thread.

**Solution:** configure `replyStyle` per-channel based on how the channel is set up:

```json5
{
  channels: {
    msteams: {
      replyStyle: "thread",
      teams: {
        "19:abc...@thread.tacv2": {
          channels: {
            "19:xyz...@thread.tacv2": {
              replyStyle: "top-level",
            },
          },
        },
      },
    },
  },
}
```

### Resolution precedence

When the bot sends a reply into a channel, `replyStyle` is resolved from the most specific override down to the default. The first non-`undefined` value wins:

1. **Per-channel** - `channels.msteams.teams.<teamId>.channels.<conversationId>.replyStyle`
2. **Per-team** - `channels.msteams.teams.<teamId>.replyStyle`
3. **Global** - `channels.msteams.replyStyle`
4. **Implicit default** - derived from `requireMention`:
   - `requireMention: true` → `thread`
   - `requireMention: false` → `top-level`

If you set `requireMention: false` globally without an explicit `replyStyle`, mentions in Posts-style channels surface as top-level posts even when the inbound was a thread reply. Pin `replyStyle: "thread"` at the global, team, or channel level to avoid surprises.

For proactive sends into a stored channel conversation (queued tool-call replies, long-running agents), the same team/channel resolution applies; group chats and personal (DM) conversations always resolve to `top-level` for proactive sends regardless of `replyStyle`.

### Thread context preservation

When `replyStyle: "thread"` is in effect and the bot was @mentioned from inside a channel thread, OpenClaw re-attaches the original thread root to the outbound conversation reference (`19:...@thread.tacv2;messageid=<root>`) so the reply lands inside the same thread. This holds for both live (in-turn) sends and proactive sends made after the Bot Framework turn context has expired (e.g., long-running agents, queued tool-call replies via `mcp__openclaw__message`).

The thread root is taken from the stored `threadId` on the conversation reference. Older stored references that predate `threadId` fall back to `activityId` (whatever inbound activity last seeded the conversation), so existing deployments keep working without a re-seed.

When `replyStyle: "top-level"` is in effect, channel-thread inbounds are intentionally answered as new top-level posts; no thread suffix is attached. This is correct for Threads-style channels; top-level posts where you expected threaded replies means `replyStyle` is set incorrectly for that channel.

## Delivery cancellation and retries

Task and queue deliveries of text, images, files, and presentation cards check
their current delivery authority before each Teams request, including after
token acquisition and rate-limit waits. Cancellation stops requests that have
not yet begun. Messages and file cards already accepted by Teams retain their
delivery receipts; a partially completed text-and-media send retains its
accepted parts.

Required SharePoint uploads, member lookups, sharing links, and redirects check
the same authority before continuing. An uploaded SharePoint file is preparation
for the Teams file card; the upload alone does not confirm delivery to the chat.

## Outbound mentions

Use `@[Name](id)` in outgoing text, replacing `id` with a Teams user/bot ID or
Microsoft Entra object ID. Escape brackets inside the display name as `\[` and
`\]`: `Alice \[Ops\]` becomes `Alice [Ops]` in the native mention. Use `\\` for
an escaped backslash. The same formatting applies to message edits and file captions.

## Attachments and images

**Current limitations:**

- **DMs:** images and file attachments work via Teams bot file APIs.
- **Channels/groups:** attachments live in M365 storage (SharePoint/OneDrive). The webhook payload only includes an HTML stub, not the actual file bytes. **Graph API permissions are required** to download channel attachments.
- For explicit file-first sends, use `action=upload-file` with `media` / `filePath` / `path`; optional `message` becomes the accompanying text/comment, and `filename` (or `title`) overrides the uploaded name.

Without Graph permissions, channel messages with images arrive as text-only (the image content is not accessible to the bot).
By default, OpenClaw only downloads media from Microsoft/Teams hostnames. Override with `channels.msteams.mediaAllowHosts` (use `["*"]` to allow any host).
Authorization headers are only attached for hosts in `channels.msteams.mediaAuthAllowHosts` (defaults follow `channels.msteams.cloud`; see [Configuration](/channels/msteams/configuration) for the per-cloud defaults and a US government example, since setting the list replaces the defaults). Each host receives one token: Graph and SharePoint hosts the Graph token, other hosts the Bot Framework token. Keep this list strict (avoid multi-tenant suffixes).

## Sending files in group chats

Bots can send files in DMs using the built-in FileConsentCard flow. **Sending files in group chats/channels** requires additional setup:

| Context                  | How files are sent                           | Setup needed                                              |
| ------------------------ | -------------------------------------------- | --------------------------------------------------------- |
| **DMs**                  | FileConsentCard → user accepts → bot uploads | Works out of the box                                      |
| **Group chats/channels** | Upload to SharePoint → native file card      | Graph permissions; group chats require `sharePointSiteId` |
| **Images (any context)** | Base64-encoded inline                        | Works out of the box                                      |

### Why group chats need SharePoint

Bots use an application identity, while Microsoft Graph's `/me` resource [requires a signed-in user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0). To send files in group chats/channels, the bot uploads to a **SharePoint site** and creates a sharing link.

### Setup

1. **Add Graph API permissions** in Entra ID (Azure AD) → App Registration:
   - `Sites.ReadWrite.All` (Application) - upload files to SharePoint.
   - `ChatMember.Read.All` (Application) - least-privileged tenant-wide permission for group-chat file sends. `Chat.Read.All` also works and already covers this when group-chat history is enabled. As a per-chat alternative, use the `ChatMember.Read.Chat` [resource-specific consent permission](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent).
2. **Grant admin consent** for the tenant.
   Standard channels automatically resolve their team's SharePoint site when `sharePointSiteId` is omitted. Discovery uses `GET /groups/{groupId}/sites/root` with the existing `Sites.ReadWrite.All` grant. The channel check uses the existing `ChannelSettings.Read.Group` RSC grant from the [Teams app manifest](/channels/msteams/manifest-and-permissions#current-teams-rsc-permissions-manifest); no additional Graph permissions are required. Site IDs are cached per account, tenant, bot, and team, up to 500 entries, and refreshed on restart.

Group chats and private/shared channels require an explicit site. An explicit `sharePointSiteId` always takes precedence; choose a site whose membership includes the intended recipients. To configure one:

3. **Get your SharePoint site ID:**

   ```bash
   # Via Graph Explorer or curl with a valid token:
   curl -H "Authorization: Bearer $TOKEN" \
     "https://graph.microsoft.com/v1.0/sites/{hostname}:/{site-path}"

   # Example: for a site at "contoso.sharepoint.com/sites/BotFiles"
   curl -H "Authorization: Bearer $TOKEN" \
     "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com:/sites/BotFiles"

   # Response includes: "id": "contoso.sharepoint.com,guid1,guid2"
   ```

4. **Configure OpenClaw:**

   ```json5
   {
     channels: {
       msteams: {
         // ... other config ...
         sharePointSiteId: "contoso.sharepoint.com,guid1,guid2",
       },
     },
   }
   ```

### Sharing behavior

| Context and permission                                                  | Sharing behavior                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------- |
| Channel + `Sites.ReadWrite.All`                                         | Organization-wide sharing link (anyone in org can access) |
| Group chat + `Sites.ReadWrite.All` + a supported chat-member read grant | Per-user sharing link (only chat members can access)      |
| Group chat without a supported chat-member read grant                   | Send is blocked                                           |

Per-user sharing is more secure since only chat participants can access the file. OpenClaw requires a successful member lookup for group chats; timeouts, transport failures, empty results, and Graph API denials fail the send instead of widening access to the organization.

### Fallback behavior

| Scenario                                                         | Result                                            |
| ---------------------------------------------------------------- | ------------------------------------------------- |
| Group chat + file + SharePoint and member permissions configured | Upload to SharePoint, send a native file card     |
| Group chat + file + missing SharePoint or member permissions     | Fail with an actionable configuration error       |
| Standard channel + file + no `sharePointSiteId`                  | Resolve the team site and send a native file card |
| Channel + file + `sharePointSiteId` configured                   | Upload to SharePoint, send a native file card     |
| Personal chat + file                                             | FileConsentCard flow (works without SharePoint)   |
| Any context + image                                              | Base64-encoded inline (works without SharePoint)  |

### Files stored location

Uploaded files are stored in a `/OpenClawShared/` folder in the resolved or configured SharePoint site's default document library.

## Formatting

Teams markdown is more limited than Slack or Discord:

- Basic formatting works: **bold**, _italic_, `code`, links.
- Text edits, file captions, and finalized streaming replies use the same Markdown conversion and user-mention formatting as normal messages. Streaming previews may show unfinished Markdown until the final reply replaces them.
- Complex markdown (tables, nested lists) may not render correctly.
- Adaptive Cards are supported for approval prompts, polls, and semantic presentation sends (see [Cards and actions](/channels/msteams/cards-and-actions)).
