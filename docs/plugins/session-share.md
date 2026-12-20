---
summary: "Share selected OpenClaw sessions through paired nodes or outbound Gateway reads"
read_when:
  - Sharing personal OpenClaw sessions with a team Gateway
  - Pairing a node that exposes only session listings and transcripts
  - Configuring attribution for sessions from another Gateway
title: "Session Share plugin"
---

The bundled `session-share` plugin lets teammates read selected sessions from another OpenClaw Gateway in the Control UI. The source operator chooses session groups to publish and can narrow them by person. The receiver gets a read-only **OpenClaw sessions** catalog; it cannot run agents on the source machine.

A source connects in one of two ways: a paired node host on the source machine, or an [outbound Gateway pull](#outbound-gateway-pull) from the receiver. For sanitized snapshots of external coding sessions, see [Beam](/plugins/beam).

## Before you begin

- Both machines need OpenClaw with the Session Share plugin, which is disabled by default.
- Run the source node host as the same OS user and with the same `OPENCLAW_STATE_DIR`, configuration, and `OPENCLAW_CONFIG_PATH` (if custom) as the source Gateway. The node reads the configured `session.store`.
- The receiver needs a reachable, authenticated Gateway endpoint and permission to approve device pairing.

## Choose sessions on the source

Enable the plugin on the source and choose the session groups to publish:

```json5
{
  plugins: {
    entries: {
      "session-share": {
        enabled: true,
        config: {
          share: { groups: ["Team"] },
        },
      },
    },
  },
}
```

Then, in the source Control UI, move the sessions you want to share into the **Team** group.

| Key                        | Rule                                                                                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `share.groups`             | Required. Exact session group names, combined with **OR**. Missing, empty, or malformed groups publish nothing.                                                                                                                                                                       |
| `share.involvingProfileId` | Optional for node sharing. A **full source-local profile ID**, combined with groups using **AND**. Matches sessions the person owns or takes part in; a mention alone does not count. Names, emails, GitHub logins, shortened IDs, unknown IDs, and malformed values publish nothing. |

Subagents, incognito sessions, drafts, and sessions adopted from other catalogs are never published. Sessions with recorded spawn lineage are also excluded; a user-created fork is eligible.

Restart the source node host after changing plugin configuration; the source Gateway applies it automatically. Removing a session's matching group or person revokes new and in-flight transcript reads, but a receiver can keep text it already read.

## Filter shared sessions by person

The sidebar's **Owned by me** and **Involving me** filters can query a supporting source. They only narrow what the source already publishes. **Involving me** also includes recorded mentions.

The receiver matches you to the source through your verified numeric GitHub account ID, which the source must link to exactly one profile. When a link is missing, or the source is older or not approved for filtering, the receiver still lists the shared rows and shows partial-filter guidance. Update and approve the source, or choose **All owners**.

Node sources need both optional catalog commands, approved on the receiver. Complete the steps in [Open original on a paired node](#open-original-on-a-paired-node) (only the filters can skip step 2):

- `openclaw.sessions.catalog.list.v1`
- `openclaw.sessions.catalog.read.v1`

Outbound Gateway sources must advertise `session-share.catalog.list` and `session-share.catalog.read`.

## Outbound Gateway pull

A receiver can open an outbound WSS connection to a source Gateway instead of accepting a source node. The receiver needs no listener or tunnel.

On the source, set all of these. Anything missing or empty publishes nothing over Gateway RPC:

- `gateway.sessionControl.publicationReadEnabled: true`
- `share.gateway: true`
- `share.groups`
- `share.involvingProfileId`
- `share.gatewayDeviceIds`: the exact approved reader device IDs

On the receiver, configure a source under `gateways`:

```json5
{
  plugins: {
    entries: {
      "session-share": {
        enabled: true,
        config: {
          gateways: {
            team: {
              url: "wss://team.example.com",
              label: "Team",
              deviceIdentityKey: "session-share:team",
              deviceToken: { source: "env", provider: "default", id: "TEAM_DEVICE_TOKEN" },
              cloudflareAccess: {
                clientId: { source: "env", provider: "default", id: "TEAM_ACCESS_ID" },
                clientSecret: { source: "env", provider: "default", id: "TEAM_ACCESS_SECRET" },
              },
            },
          },
        },
      },
    },
  },
}
```

- Credentials must use SecretRefs and stay on the receiver Gateway.
- Create a dedicated, named, non-primary device identity in advance and approve its token with exactly the `operator.session-share.read` scope through the source's device pairing. Broader operator tokens are rejected. Do not reuse a human operator's device identity: the device store keeps one token per role.
- `deviceIdentityKey` selects that identity from the receiver's credential store. A missing identity fails closed; this feature never creates one.
- A Cloudflare service token admits the connection at the edge only. The device token is still required.
- After changing the source URL, `deviceIdentityKey`, or credential references, restart the service.

Turning off `publicationReadEnabled` denies new reads; a read already in progress may finish. Gateway sources appear in the same read-only catalog as nodes. The console refreshes a selected transcript every five seconds while its pane is visible.

## Enable the receiver and pair the source

On the receiver Gateway:

```bash
openclaw plugins enable session-share
openclaw devices join-code
```

Keep the join URL private. On the source machine, use it with the two read-only commands:

```bash
openclaw connect <join-url> --service \
  --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1
```

Always pass `--commands`: without an allowlist, a node host can advertise other capabilities. The saved allowlist stays in effect when the service restarts. Omit `--service` to run in the foreground.

Approve the source device on the receiver:

```bash
openclaw devices list
openclaw devices approve <requestId>
openclaw nodes list
```

Check that the pairing request and connected node declare only `openclaw.sessions.list.v1` and `openclaw.sessions.read.v1`, with the `openclaw-sessions` capability. See [Connect](/cli/connect) for join-code expiry and [Nodes](/nodes#restrict-the-node-command-surface) for the command allowlist.

## Read shared sessions

In the receiver Control UI, shared rows appear under the source node's heading in **OpenClaw sessions**. Selecting a row opens its transcript view-only. Only user and assistant conversation text is shared; thinking, tool calls, and tool results are omitted.

Every permitted viewer on the receiver can read published sessions, not just the named owner. Viewers need `operator.read`; on role-restricted Gateways, their role must also permit viewing others' sessions (`sessions.others: "view"`, `"suggest"`, or `"write"`). See [Operator scopes](/gateway/operator-scopes).

The catalog refreshes every 30 seconds and needs the source node connected. Limits:

| Limit                        | Value                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Sessions per source          | 10,000 and 16 MiB of listing data. Over the limit, the refresh fails; reduce the shared groups on the source.                 |
| Sources held at once         | 32 nodes, with four refreshes at a time. Extra nodes show a loading state first.                                              |
| Refresh time                 | 30 seconds per call, five minutes in total. Failures back off from 30 seconds to five minutes; select **Retry** to retry now. |
| Raw transcript read per page | 8 MiB. A larger single entry returns an error; inspect it on the source Gateway.                                              |

To read a session whose transcript is archived, open it on the source Gateway first.

## Attribute the source node

Receiver-side identity settings are optional and keyed by the node ID from `openclaw nodes list`:

```json5
{
  plugins: {
    entries: {
      "session-share": {
        enabled: true,
        config: {
          nodes: {
            "<nodeId>": {
              owner: "github:octocat",
              linkGitHubIdentities: true,
            },
          },
        },
      },
    },
  },
}
```

- `owner` accepts `github:<login>` or `profile:<profileId>`. It is the default attribution for rows without a human creator and grants no access. A GitHub login must belong to a local profile with a verified GitHub identity.
- `linkGitHubIdentities` (default `false`) shows remote people as the local profile with the same verified numeric GitHub account ID. Matching login text alone is not enough.

Without these settings, attribution stays remote. One plugin configuration can hold both source and receiver settings.

## Open original on a paired node

The shared-session menu can open an eligible session on the source Control UI in a separate tab. The source asks for its own sign-in and applies its own permissions. Outbound Gateway sources do not support this.

Follow the steps in order: the Gateway withholds a command that is not allowed when the node connects.

1. On the receiver, add both catalog commands to the existing `gateway.nodes.commands.allow` array. Keep any commands already present. A matching `gateway.nodes.commands.deny` entry overrides it.

   ```json5
   {
     gateway: {
       nodes: {
         commands: {
           allow: ["openclaw.sessions.catalog.list.v1", "openclaw.sessions.catalog.read.v1"],
         },
       },
     },
   }
   ```

2. On the receiver, set the source Control UI address for that node:

   ```json5
   {
     plugins: {
       entries: {
         "session-share": {
           config: {
             nodes: {
               "<nodeId>": {
                 controlUiOrigin: "https://team.example.com",
                 controlUiBasePath: "/openclaw",
               },
             },
           },
         },
       },
     },
   }
   ```

   `controlUiOrigin` is an HTTP(S) origin with no credentials, path, query, or fragment. Set `controlUiBasePath` only when the source serves its Control UI under a path prefix. Choose the address yourself. Never copy it from a node IP address or from anything the source sends.

3. On the source, save all four command IDs. `--commands` replaces the saved list:

   ```bash
   openclaw node install --force \
     --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1,openclaw.sessions.catalog.list.v1,openclaw.sessions.catalog.read.v1
   ```

   For a foreground node, pass the same list to `openclaw node run`.

4. On the receiver, approve the widened command surface and confirm that the node has four commands:

   ```bash
   openclaw nodes pending
   openclaw nodes approve <requestId>
   openclaw nodes describe --node <nodeId>
   ```

Links follow the source's current routing; they are not permanent session addresses.

### Relationship filtering

For integrators, the catalog commands accept these extra inputs:

- List and read accept `profileRelation`: `owned` or `involving`, with a numeric `github-account` target.
- Node list also accepts `includeOriginalPath` (default `false`). Gateway list does not.
- Gateway sources advertise the catalog methods in `features.methods`. The `session-share.list` and `session-share.read` methods still work without filters.

## Security boundary

- The receiver trusts the paired device for the identity claims in its publication. Attribution is display metadata and never grants access.
- With the two-command allowlist, the node exposes no shell execution, filesystem browsing, terminal uploads, plugin tools, MCP servers, skills, worker hosting, or computer use. The optional catalog pair is also read-only. Every transcript read rechecks whether the session is still shared.
- The receiver does not need the source Gateway's HTTP endpoint or credentials for node sharing.
- An approved reader can query any numeric GitHub account ID, which can disclose whether the account resolves and its owner, participant, or mention membership in sessions already published to that reader.
- Shared text is **not** secret-masked, and catalog metadata may include workspace paths or branch names. Review sessions for credentials before publishing, and treat received transcripts as untrusted text.

## Troubleshooting

To undo the sessions-only setup, run `openclaw node run --all-commands` in the foreground or `openclaw node install --force --all-commands` for the service. This restores the full default node surface.

**The source node fails with no allowed commands**

Enable `session-share` on the source, set a non-empty `share.groups`, restart the node host, and check the exact command IDs.

**The node connects but no OpenClaw sessions host appears**

Enable the plugin on the receiver. In `openclaw nodes list`, the source must declare both session commands and be approved for them.

**The host appears but a session is missing**

Check its group and person on the source, and whether it is a subagent, incognito, a draft, or adopted from another catalog. Check that the source node uses the same user and state directory as the source Gateway. On a role-restricted receiver, check the viewer's permission to view others' sessions.

**A transcript read fails after a row was visible**

Refresh the catalog. The source may be offline, or the session may be deleted or no longer shared. Reconnect the source node; do not broaden its command allowlist.

**Catalog refreshes sometimes take 30 seconds**

With receiver diagnostics and warning logs enabled, `gateway/session-catalog` logs refreshes that take at least one second. On a `TIMEOUT`, `nodeCommandDispatched: true` means the command was sent, so inspect the source node and its connection; `false` means it was not sent.

**Open original is disabled**

Check each step in [Open original on a paired node](#open-original-on-a-paired-node). `openclaw nodes describe --node <nodeId>` must list `openclaw.sessions.catalog.list.v1`, and the node needs a valid `controlUiOrigin`. If you allowed the command after the source connected, run `openclaw node restart` on the source, then approve the request in `openclaw nodes pending`.

**Names do not link to local profiles**

Check the configured node ID and `linkGitHubIdentities`. Both profiles need the same verified numeric GitHub account ID.

## Related

- [Connect a node](/cli/connect)
- [Node command allowlists](/nodes#restrict-the-node-command-surface)
- [Multiplayer](/start/multiplayer)
- [Beam](/plugins/beam)
- [User model](/concepts/user-model)
