---
summary: "Microsoft Teams app manifest, RSC permissions, and the Graph permissions each capability needs"
read_when:
  - Building or updating the Teams app manifest
  - Deciding which RSC or Microsoft Graph permissions to grant
  - Channel images or history are missing
title: "Microsoft Teams manifest and permissions"
sidebarTitle: "Manifest and permissions"
---

## Current Teams RSC permissions (manifest)

The Teams app needs these resource-specific consent (RSC) permissions. They apply only in the team or chat where the app is installed.

**For channels (team scope):**

- `ChannelMessage.Read.Group` (Application) - receive all channel messages without @mention
- `ChannelMessage.Send.Group` (Application)
- `Member.Read.Group` (Application)
- `Owner.Read.Group` (Application)
- `ChannelSettings.Read.Group` (Application)
- `TeamMember.Read.Group` (Application)
- `TeamSettings.Read.Group` (Application)

**For group chats:**

- `ChatMessage.Read.Chat` (Application) - receive all group chat messages without @mention

Add RSC permissions via the Teams CLI:

```bash
teams app rsc add <teamsAppId> ChannelMessage.Read.Group --type Application
```

## Example Teams manifest (redacted)

Minimal, valid example with the required fields. Replace IDs and URLs.

```json5
{
  $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.23/MicrosoftTeams.schema.json",
  manifestVersion: "1.23",
  version: "1.0.0",
  id: "00000000-0000-0000-0000-000000000000",
  name: { short: "OpenClaw" },
  developer: {
    name: "Your Org",
    websiteUrl: "https://example.com",
    privacyUrl: "https://example.com/privacy",
    termsOfUseUrl: "https://example.com/terms",
  },
  description: { short: "OpenClaw in Teams", full: "OpenClaw in Teams" },
  icons: { outline: "outline.png", color: "color.png" },
  accentColor: "#5B6DEF",
  bots: [
    {
      botId: "11111111-1111-1111-1111-111111111111",
      scopes: ["personal", "team", "groupChat"],
      isNotificationOnly: false,
      supportsCalling: false,
      supportsVideo: false,
      supportsFiles: true,
    },
  ],
  webApplicationInfo: {
    id: "11111111-1111-1111-1111-111111111111",
  },
  authorization: {
    permissions: {
      resourceSpecific: [
        { name: "ChannelMessage.Read.Group", type: "Application" },
        { name: "ChannelMessage.Send.Group", type: "Application" },
        { name: "Member.Read.Group", type: "Application" },
        { name: "Owner.Read.Group", type: "Application" },
        { name: "ChannelSettings.Read.Group", type: "Application" },
        { name: "TeamMember.Read.Group", type: "Application" },
        { name: "TeamSettings.Read.Group", type: "Application" },
        { name: "ChatMessage.Read.Chat", type: "Application" },
      ],
    },
  },
}
```

### Manifest caveats (must-have fields)

- `bots[].botId` **must** match the Azure Bot App ID.
- `webApplicationInfo.id` **must** match the Azure Bot App ID.
- `bots[].scopes` must include the surfaces you plan to use (`personal`, `team`, `groupChat`).
- `bots[].supportsFiles: true` is required for file handling in personal scope.
- `authorization.permissions.resourceSpecific` must include channel read/send for channel traffic.

### Updating an existing app

```bash
# Download, edit, and re-upload the manifest
teams app manifest download <teamsAppId> manifest.json
# Edit manifest.json locally...
teams app manifest upload manifest.json <teamsAppId>
# Version is auto-bumped if content changed
```

After updating, reinstall the app in each team, and **fully quit and relaunch Teams** (not just close the window) to clear cached app metadata.

<details>
<summary>Manual manifest update (without CLI)</summary>

1. Update `manifest.json` with the new settings.
2. **Increment the `version` field** (e.g., `1.0.0` → `1.1.0`).
3. **Re-zip** the manifest with icons (`manifest.json`, `outline.png`, `color.png`).
4. Upload the new zip:
   - **Teams Admin Center:** Teams apps → Manage apps → find your app → Upload new version.
   - **Sideload:** Teams → Apps → Manage your apps → Upload a custom app.

</details>

## Capabilities: RSC only vs Graph

### With **Teams RSC only** (app installed, no Graph API permissions)

Works:

- Read channel message **text** content.
- Send channel message **text** content.
- Receive **personal (DM)** file attachments.

Does NOT work:

- Channel/group **image or file contents** (payload only includes an HTML stub).
- Downloading attachments stored in SharePoint/OneDrive.
- Reading message history beyond the live webhook event.

### With **Teams RSC + Microsoft Graph Application permissions**

Adds:

- Downloading hosted content (images pasted into messages).
- Downloading file attachments stored in SharePoint/OneDrive.
- Reading channel/chat message history via Graph.

### RSC vs Graph API

RSC delivers live messages while the bot runs and needs only the app manifest. Graph reads message history, including messages sent while the bot was offline. It needs `ChannelMessage.Read.All` and admin consent.

## Graph-enabled media + history

Add only the permissions you need:

1. Entra ID (Azure AD) **App Registration** → add Graph **Application permissions**:

   | Permission                | Needed for                                       |
   | ------------------------- | ------------------------------------------------ |
   | `ChannelMessage.Read.All` | Channel attachments and history                  |
   | `Chat.Read.All`           | Group-chat attachments and history               |
   | `Files.Read.All`          | Downloading attachments from SharePoint/OneDrive |

2. **Grant admin consent** for the tenant.
3. Bump the Teams app **manifest version**, re-upload, and **reinstall the app in Teams**.
4. **Fully quit and relaunch Teams** to clear cached app metadata.

<Warning>
`Files.Read.All` lets the app read any file in the tenant. Any sender allowed to message the bot can name a file as an attachment.
</Warning>

To limit file reads to chosen sites, use `Sites.Selected` instead and grant the app access to those sites:

- It works only if the app has neither `Files.Read.All` nor `Sites.ReadWrite.All` (used for [sending files](/channels/msteams/messaging#sending-files-in-group-chats)). Both allow reads anywhere.
- Set `sharePointSiteId` to a selected site if the bot sends files. This setting also applies to channels: it replaces site discovery, and OpenClaw creates an organization-wide link for channel files. See [Sending files](/channels/msteams/messaging#sending-files-in-group-chats).
- Group-chat files are stored in the sender's OneDrive. The bot can read them only if that OneDrive is also selected.

### Channel/group file recovery (`graphMediaFallback`)

Teams sometimes delivers a message without any sign that it had a file. If files go missing in channels or group chats, grant the permissions above and set:

```json5
{
  channels: {
    msteams: {
      graphMediaFallback: true,
    },
  },
}
```

This adds a Graph request for most messages without media.

**User mentions:** To mention users who are **not in the current conversation**, add the `User.Read.All` (Application) permission and grant admin consent.
