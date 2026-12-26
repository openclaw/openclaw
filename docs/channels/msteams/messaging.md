---
summary: "Microsoft Teams session routing, reply style, attachments, and file sending"
read_when:
  - Choosing between threaded and top-level replies
  - Attachments arrive without content
  - Sending files into a group chat or channel
title: "Microsoft Teams message behavior"
sidebarTitle: "Message behavior"
---

## Routing and sessions

| Conversation    | [Session](/concepts/session)                             |
| --------------- | -------------------------------------------------------- |
| Direct messages | `agent:<agentId>:main`, shared with other DMs by default |
| Channels        | `agent:<agentId>:msteams:channel:<conversationId>`       |
| Group chats     | `agent:<agentId>:msteams:group:<conversationId>`         |

## Channel metadata

The message tool's `channel-list` action requires `teamId`. The `channel-info`
action requires both `teamId` and `channelId`. Pinning and unpinning work only in
chats, not in channels.

<a id="graph-actions" />
<a id="delivery-cancellation-and-retries" />

## Reply style: threads vs posts

Teams channels come in two styles:

| Style                    | Description                                               | Recommended `replyStyle` |
| ------------------------ | --------------------------------------------------------- | ------------------------ |
| **Posts** (classic)      | Messages appear as cards with threaded replies underneath | `thread` (default)       |
| **Threads** (Slack-like) | Messages flow linearly, more like Slack                   | `top-level`              |

OpenClaw cannot detect the style. If replies are nested awkwardly, or appear as new posts instead of in the thread, set `replyStyle` for that channel:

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

The first value that is set wins:

1. **Per-channel** - `channels.msteams.teams.<teamId>.channels.<conversationId>.replyStyle`
2. **Per-team** - `channels.msteams.teams.<teamId>.replyStyle`
3. **Global** - `channels.msteams.replyStyle`
4. **Implicit default** - derived from `requireMention`:
   - `requireMention: true` → `thread`
   - `requireMention: false` → `top-level`

If you set `requireMention: false` for Posts-style channels, also set `replyStyle: "thread"`. Otherwise replies become new top-level posts.

<a id="thread-context-preservation" />

With `replyStyle: "thread"`, long-running and queued replies also go to the original thread.

## Outbound mentions

Use `@[Name](id)` in outgoing text, edits, and file captions. `id` is a Teams user or
bot ID, or a Microsoft Entra object ID. Escape brackets in the name as `\[` and `\]`,
and a backslash as `\\`.

## Attachments and images

- **DMs:** receiving images and files works without extra setup.
- **Channels and groups:** receiving images and files needs [Graph permissions](/channels/msteams/manifest-and-permissions#graph-enabled-media-+-history). Without them, the bot sees only the text.
- **Sending:** use `action=upload-file` with `media`, `filePath`, or `path`. `message` adds text, and `filename` (or `title`) sets the file name.

OpenClaw downloads media only from Microsoft/Teams hosts. Change this with `channels.msteams.mediaAllowHosts` (`["*"]` allows any host). `channels.msteams.mediaAuthAllowHosts` lists the hosts that receive the bot's access token, so keep it short. See [Media hosts](/channels/msteams/configuration#media-hosts).

## Sending files in group chats

Bots can send files in DMs using the built-in FileConsentCard flow. **Sending files in group chats/channels** requires additional setup:

| Context                  | How files are sent                           | Setup needed                                              |
| ------------------------ | -------------------------------------------- | --------------------------------------------------------- |
| **DMs**                  | FileConsentCard → user accepts → bot uploads | Works out of the box                                      |
| **Group chats/channels** | Upload to SharePoint → native file card      | Graph permissions; group chats require `sharePointSiteId` |
| **Images (any context)** | Base64-encoded inline                        | Works out of the box                                      |

<a id="why-group-chats-need-sharepoint" />

### Setup

1. **Add Graph API permissions** in Entra ID (Azure AD) → App Registration:
   - `Sites.ReadWrite.All` (Application) - upload files to SharePoint.
   - `ChatMember.Read.All` (Application) - least-privileged tenant-wide permission for group-chat file sends. `Chat.Read.All` also works and already covers this when group-chat history is enabled. As a per-chat alternative, use the `ChatMember.Read.Chat` [resource-specific consent permission](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent).
2. **Grant admin consent** for the tenant.

3. **Get your SharePoint site ID.** Standard channels do not need one, because OpenClaw finds the team's site itself. Group chats and private or shared channels do. Choose a site that the recipients can access; it is then used for all file sends.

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

| Context and permission                                                  | Sharing behavior                                                       |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Channel + `Sites.ReadWrite.All`                                         | Organization-wide sharing link (anyone in the organization can use it) |
| Group chat + `Sites.ReadWrite.All` + a supported chat-member read grant | Per-user sharing link (only the chat members can use it)               |
| Group chat without a supported chat-member read grant                   | Send is blocked                                                        |

If OpenClaw cannot look up the group chat's members, the send fails. It never falls back to an organization-wide link.

<a id="fallback-behavior" />

### Files stored location

Files are stored in the `/OpenClawShared/` folder (or `sharePointFolder`) of the SharePoint site's default document library.

Each file inherits the permissions of this folder. The file card opens the file directly. It does not use the sharing link. People who open the file card need access to the file through this folder or another SharePoint grant. If they do not have access, SharePoint can ask them to request access.

The sharing link is separate, and OpenClaw does not post it. Only people who open the sharing link get access through it. In a group chat, only the chat members can use it. In a channel, anyone signed in to the organization can use it.

Choose a folder whose permissions fit the people who must see the files.

`sharePointFolder` must be a single folder name that SharePoint allows. OpenClaw rejects path separators, `" * : < > ? |`, `#` and `%` (a tenant can disallow them), a trailing period, a leading `~`, `_vti_`, names longer than 255 characters, and reserved names such as `CON` or `forms`. SharePoint limits the whole decoded path, including the library and the file name, to 400 characters.

## Formatting

Teams markdown is more limited than Slack or Discord:

- Basic formatting works: **bold**, _italic_, `code`, links.
- Complex markdown (tables, nested lists) may not render correctly. For richer layouts, use [presentation cards](/channels/msteams/cards-and-actions#presentation-cards).
