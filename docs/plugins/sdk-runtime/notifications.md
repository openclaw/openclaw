---
doc-schema-version: 1
summary: "Add, update, and clear plugin items in the Notifications panel"
read_when:
  - Your plugin needs a person to do something
  - Your plugin wants to tell people about an update
title: "Plugin runtime notifications"
sidebarTitle: "Notifications"
---

Tell people that your plugin needs them or has an update. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

**`publishNotification`** adds an item to the **Plugins** tab of the
Notifications panel. Any plugin can call it, including from a background
service. **`clearNotification({ key })`** removes the item for everyone.
Both are missing on older OpenClaw versions, so check before you call them.

```typescript
await api.runtime.gateway.publishNotification?.({
  key: `report:${reportId}`,
  kind: "action",
  audience: { sessionKey, requiredScopes: ["operator.admin"] },
  title: "Review the weekly report",
  page: { id: "report", params: { reportId } },
});
```

| Field      | What it does                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`      | Identifies the item within your plugin. Publishing the same key again updates it without a new alert.                                                                   |
| `kind`     | `action` needs a person: it counts on the badge, can send an alert, and stays until you clear it. `info` is an update: no badge or alert, and it expires after 14 days. |
| `audience` | `{ sessionKey, agentId? }` for people involved in a session, `{ profileId }` for one person, or `{ admins: true }`.                                                     |
| `page`     | Your registered Control UI page and short string parameters.                                                                                                            |
| `alert`    | `true` makes an updated item count as new again, even for people who dismissed it.                                                                                      |

Session and profile audiences need `operator.read`. If your page needs more,
list it in `requiredScopes`; OpenClaw can't read access rules from the page.
Titles can have up to 120 characters and `body` up to 280. A plugin can have
100 items, and publishing another one fails until you clear one. People can
mute a plugin. Disabling the plugin hides its items.

## Related

- [Receive plugin alerts](/web/notifications#receive-plugin-alerts)
