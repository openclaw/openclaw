---
summary: "Turn on and use OpenClaw's preview features, including Labs and OpenClaw ID remote access"
title: "Experimental features"
doc-schema-version: 1
read_when:
  - You see an `.experimental` config key and want to know whether it is stable
  - You want to try preview runtime features without confusing them with normal defaults
  - You want one place to find the currently documented experimental flags
---

Experiments can change quickly. Most are off by default. Try them in a small setup first.

All [plugin APIs](/plugins/sdk-overview#api-stability) are also experimental, but need no Labs switch. Native plugin UI is on for enabled plugins. To turn off user-installed browser code, use the [advanced opt-out](/plugins/feature-plugins#enable-custom-plugin-ui).

## Currently documented flags

| Surface                 | Key                                                                     | Use it when                                                                                                                       | More                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Codex harness           | `plugins.entries.codex.config.appServer.experimental.sandboxExecServer` | You want native Codex app-server 0.143.0 or newer to target an OpenClaw sandbox-backed exec-server instead of disabling Code Mode | [Codex approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox#sandboxed-native-execution) |
| Cloud workers           | `cloudWorkers.desktop`                                                  | You want to watch or control desktop-capable cloud worker environments from the Control UI                                        | [Cloud device desktop](/gateway/cloud-workers#desktop-interactive)                                         |
| This computer’s desktop | `desktop.host.enabled`                                                  | You want to watch or control the Gateway host through its VNC or Screen Sharing server                                            | [Desktop](/gateway/configuration-reference#desktop)                                                        |
| OpenClaw ID             | `gateway.openclawId.enabled`                                            | You want to open this claw from your other devices through OpenClaw ID, without opening a port                                    | [OpenClaw ID remote access](#openclaw-id-remote-access)                                                    |
| Speech bubbles          | `gateway.controlUi.experimental.chatBubbles`                            | You want to try conversation bubbles and compact activity; Home defaults on while the lab is enabled                              | [Chat](/web/control-ui/chat)                                                                               |
| Local embeddings        | `agents.defaults.experimental.localEmbeddings`                          | Find chats by meaning                                                                                                             | [Local embeddings](#local-embeddings)                                                                      |
| Usage-ranked tool index | `agents.defaults.experimental.usageRankedToolIndex`                     | You want frequently and recently used tools to take priority in bounded prompt indexes                                            | [Usage-ranked tool index](#usage-ranked-tool-index)                                                        |

## Control UI Labs

**Settings → Labs** saves changes immediately without a restart.

- **Audio recordings** is off by default. Turn it on to [send mic clips](/web/control-ui/chat#send-a-recording) to compatible models. When off, the mic dictates text; you can still upload files and play recordings.
- **Cloud device desktop** controls access to existing desktop-capable workers. Changing a profile’s `settings.desktop` affects only newly provisioned workers.

These features have left Labs:

| Feature                           | Default                                                                       | Where to change it                                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="advisor" />Advisor         | Off                                                                           | **Settings → Plugins → Advisor**. See [Advisor](/plugins/reference/advisor).                                                                |
| Custom plugin UI                  | On                                                                            | `gateway.controlUi.experimental.customPlugins: false` opts out. Bundled views and backend operations stay on.                               |
| <a id="templates" />Templates     | On, at **Customize → Templates**                                              | `gateway.controlUi.experimental.templates: false` hides discovery and Add. Existing agents are unaffected. See [Templates](/cli/templates). |
| <a id="code-mode" />Code Mode     | `"auto"` when `tools.codeMode` is unset: only models whose catalog prefers it | **Settings → Agents → Agent defaults → Tools** (Auto or Off). See [Code Mode](/tools/code-mode).                                            |
| <a id="tool-search" />Tool Search | On when `tools.toolSearch` is unset                                           | **Settings → Agents → Agent defaults → Tools**. See [Tool Search](/tools/tool-search).                                                      |

## Local embeddings

If word search finds nothing, **Related chats** can suggest one chat. OpenClaw compares your search with the title and up to three exchanges from the beginning, middle and end of each chat. It skips incognito chats. Leave search open to see results update as OpenClaw checks more chats.

Turning this on downloads [hs-embed-1 and its tokenizer](https://huggingface.co/hindsight-ai/hs-embed-1/tree/241c31fa81801ed1fedc5370a008b89d8ccba025) (187 MB) and the [ONNX runtime](https://registry.npmjs.org/onnxruntime-node/1.31.1) and supporting files (116 MB, checked 2026-12-24). Use an Apple silicon Mac or a supported Linux or Windows computer with an x64 or Arm64 processor. Allow access to `huggingface.co` and `registry.npmjs.org` for the download. OpenClaw checks the files before using them. Searches and [plugin comparisons](/plugins/sdk-runtime/models#local-embeddings) run on that computer.

OpenClaw prepares recent chats first. Large histories can take several minutes. Deleting a chat removes it from the search cache. Restarting OpenClaw or turning off the feature clears the comparisons and keeps the downloaded files.

## Usage-ranked tool index

When a bounded prompt index cannot list every tool, this option puts frequently and recently used tools first. Turn on **Settings → Labs → Usage-ranked tool index**, or set:

```json5
{
  agents: {
    defaults: {
      experimental: { usageRankedToolIndex: true },
    },
  },
}
```

The default is **off**; only `true` enables it. The embedded OpenClaw runtime ranks the [Code Mode index](/tools/code-mode), the [Tool Search deferred tool directory](/tools/tool-search), and the [MCP tool directory](/tools/tool-search#mcp-tool-directory). Codex-native surfaces and Claude CLI's `ToolSearch` are not ranked.

Ranking does not turn on Code Mode or Tool Search, allow more tools, or change search results. Core coding tools keep their places, and new tools get some space for 14 days.

- Recent successful calls count more; a call loses half its weight in 14 days. Failed, cancelled, and incognito calls do not count.
- If you rename an MCP server, its tools start without history.
- A new ranking, or switching the lab on or off, takes effect after a new session, a reset, compaction, or a model change.

### Inspect, import, or reset

These commands need a running Gateway and `operator.admin`. They work while the lab is off, so you can preview past usage first. The agent defaults to `main`; use `--agent <id>` for another.

```bash
openclaw tools usage status --agent main
openclaw tools usage import --agent main --since 90 --dry-run --json
openclaw tools usage import --agent main --since 90
openclaw tools usage status --agent main --session agent:main:example --limit 20 --json
openclaw tools usage reset --agent main
```

| Command  | Gateway method and parameters                            | Effect                                                                                                                                        |
| -------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` | `toolUsage.status` (`agentId?`, `limit?`, `sessionKey?`) | Shows row count, top scores, retention, and last import. `--limit` accepts 1–100 (default 20). `--session` adds that session's fixed ranking. |
| `import` | `toolUsage.import` (`agentId?`, `sinceDays?`, `dryRun?`) | Counts calls in transcripts from the last `--since` days (1–90, default 90). `--dry-run` writes nothing.                                      |
| `reset`  | `toolUsage.reset` (`agentId?`)                           | Clears learned scores. Active rankings, transcripts, and the lab setting stay.                                                                |

`--json` returns the full report. Every subcommand accepts `--url`, `--token`, and `--timeout`.

You can repeat an import; it does not count the same call twice. The report lists errors, unknown tools, and history it could not scan.

### Storage and privacy

OpenClaw stores tool IDs, scores, and timestamps in the agent's database, plus run IDs in import records. It does not store arguments or results. Data expires after 90 days, and is removed with the agent. It is not sent to telemetry. Tool names still reach the model provider in the prompt.

## Decision assistance

Decision assistance enables [group participation](/concepts/decision-models#group-participation) and conversational tool filtering in the built-in OpenClaw runtime. Other harnesses keep their normal tools. Use the Labs switch or set:

```json5
{
  agents: {
    defaults: {
      experimental: { decisionAssistance: true },
    },
  },
}
```

The default is **off**; only `true` enables it. Objects such as `decisionAssistance: { enabled: true }` are invalid.

You also need a [Decision model](/concepts/decision-models#choose-a-provider-and-model); without one, nothing runs. An empty `agents.entries.<id>.decisionModel` turns the feature off for that agent.

The explicit `decision_evaluate` tool does not depend on this switch.

<a id="core-consumer-contract"></a>

### Conversational tool filtering

Before the primary model request, the filter asks the Decision model whether the latest message needs tools. If it clearly does not, OpenClaw omits optional tools for that turn. It never grants a denied tool or removes a required one, and the next turn starts from the normal tool set.

<Warning>
**Upgrade behavior:** a saved `decisionAssistance: true` also opts in to automatic Decision features added later. To stop them, turn the switch off or clear the agent’s Decision model.
</Warning>

**What is sent:** the current request, one or two recent exchanges, counts of tool calls, and any text that `before_prompt_build` plugin hooks add. Other system instructions, hidden reasoning, tool arguments and results, and media are not sent.

**Cost:** hosted Decision providers receive this text and may charge for it. Local providers keep it local. Filtering adds a step before the primary request, so it may not reduce latency.

| Limit                                 | Value            |
| ------------------------------------- | ---------------- |
| Current request plus recent exchanges | 6,000 characters |
| That text plus hook text              | 8,000 characters |
| Time (not configurable)               | 500 ms           |

A timeout, error, uncertain answer, or oversized request keeps the normal tools. The filter can be wrong, so a request that needs an optional tool can occasionally lose it. DEBUG logging shows each decision.

## OpenClaw ID remote access

OpenClaw ID lets you open this claw from your other devices without opening a port. It is off by default. While off, it opens no tunnel and does not contact any OpenClaw ID service. Turn on **Settings → Labs → OpenClaw ID remote access**, or set:

```json5
{
  gateway: {
    openclawId: {
      enabled: true,
      relayUrl: "https://relay.example.com/",
      // Needed to turn on remote access for a claw from the account menu
      // (you sign in with OpenClaw ID first, which needs clientId):
      issuerUrl: "https://id.example.com/api/auth",
      clientId: "<public PKCE client id>",
      discoveryUrl: "https://discovery.example.com",
      loaderDomain: "claws.example.com",
    },
  },
}
```

No service URL has a production default yet. The Gateway reports `unconfigured` until a relay and, on v2, `issuerUrl`, `discoveryUrl`, and `loaderDomain` are set. New setups use [OpenClaw ID v2](/gateway/config-gateway#openclaw-id-protocol).

<a id="make-a-claw-reachable" />

### Turn on remote access

1. Open the account menu (your avatar, bottom left).
   - **v2:** choose **Set up remote access**, then sign in. If setup can't start yet, OpenClaw says why first.
   - **v1** (`protocol: "v1"`): choose **Sign in with OpenClaw ID**, then **Turn on remote access**. If setup asks for a **Link code**, get one from **Add a claw** at `https://claws.<loaderDomain>/link`.
2. Choose a name. The address is `<name>-<account tag>.<loaderDomain>`.
3. Save the recovery kit (`OCK1-…` on v1, `OCK2-…` on v2) and confirm that you saved it. The kit never leaves the browser.
4. Finish setup. V1 approves this browser as an owner device; without a link code, you publish the claw later. On v2, add your first remote browser with the kit.

You can do this on the computer that runs the claw (direct loopback), or as an **admin** through a personal sign-in such as Tailscale Serve, Cloudflare Access, another trusted proxy, or an enterprise principal. It is refused for shared token or password connections over the network, members, non-administrators, and connections over the OpenClaw ID tunnel.

Through a personal sign-in, setup also tries to [link OpenClaw ID to your profile](#link-openclaw-id-to-your-profile). If it cannot, on v1 [invite yourself to your existing profile](#invite-someone-who-already-has-a-profile) from an approved owner browser, with your current role. On v2, your devices appear as the shared owner.

The Gateway log records who ran each step (`openclaw-id: remote access …`).

New setups use v2 unless you [select v1](/gateway/config-gateway#openclaw-id-protocol). V2 setup needs HTTPS or localhost and refuses an OpenClaw ID linked to another profile. Upgrades and resets need a local connection. Without a personal sign-in, [connect over SSH](/gateway/remote#set-up-openclaw-id-over-ssh).

### Sign in with OpenClaw ID

Where sign-in works depends on how the Control UI reaches the Gateway:

| Connection                                                                                                  | Sign-in                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gateway machine (direct loopback)                                                                           | A popup (OpenID Connect code flow with PKCE). Register `<Control UI origin>/openclaw-id/callback` for the client; `http://127.0.0.1/openclaw-id/callback` matches any loopback port. |
| Personal sign-in                                                                                            | A device code (RFC 8628) that you confirm in OpenClaw ID. The issuer must offer the device grant to the client.                                                                      |
| Shared token or password, members and owner devices over the tunnel, connections without a personal profile | Not available.                                                                                                                                                                       |

Signing in alone grants no access. The Mac app keeps its own account, separate from Safari or Chrome.

### Link OpenClaw ID to your profile

Through a personal sign-in, choose **Settings → Profile → Identity → OpenClaw ID → Link**. You may not need a second code.

- Your OpenClaw ID email must be verified and match the email you connected with (your Tailscale login or trusted-proxy identity). Email aliases on your profile do not count.
- Otherwise, unless you own the claw on v2, ask an owner to [invite you to your existing profile](#invite-someone-who-already-has-a-profile).
- An account links to one profile only. Linking one that belongs to another profile is refused. Merging profiles in **Users** keeps the link.

Once the claw's owner account is linked to your profile, owner devices appear as you instead of the shared owner. Linking does not change permissions. **Unlink** returns owner devices to the shared owner on their next connection; sessions they already created do not change.

### Member roles

A member's role comes from their Gateway profile, as defined in `gateway.roles.definitions`. Approving an invite assigns the invite's role to that profile. See [OpenClaw ID member roles](/gateway/operator-scopes#openclaw-id-member-roles) for the `admin`, `operator`, `viewer`, and `guest` presets, and [Named operator roles](/gateway/operator-scopes#named-operator-roles) for custom definitions.

**Presets.** While OpenClaw ID is on, the Gateway adds missing presets. It never changes your own definitions, `gateway.roles.default`, or `gateway.roles.assignments`.

<Warning>
Adding presets rewrites the config file as JSON and removes JSON5 comments. The preset repair in `openclaw doctor` does the same.
</Warning>

**Choose a role.** On **Access**, pick the invite's role from the defined roles. **Operator** is preselected when defined; otherwise the first role alphabetically. Roles with `operator.admin` are marked **Administrator access** and need confirmation. With no roles defined, add one in config first. Role names use 1–64 lowercase letters, digits, `-`, or `_`, and start with a letter.

**Change a role.** An owner or `operator.admin` administrator uses **Settings → Team → Roles** (`users.setRole`). The member's connections close, and they reconnect with the new permissions without another device approval. Lowering the role also [stops their running work](/concepts/multi-user#lowering-someones-role). Editing a role definition also reconnects affected members.

**Missing role.** A member whose role has no definition cannot connect and shows as **Blocked** with the missing role's name. Assign another role to restore access.

**Role enforcement:**

- Without `gateway.roles.default`, roles apply only to current members on their linked profile. Other people keep their existing access.
- With a default, roles apply to every identified profile. A profile with no resolvable role, or a role with no scopes, cannot connect.
- Clearing a role with `null` falls back to a configured GitHub mapping or the default.
- Owner devices and nodes are unchanged.

**On upgrade**, a member without an assigned role receives their membership role once. Existing assignments stay. Saved automations whose recorded permissions no longer match the role are refused.

If service status reports that presets could not be written, or that member roles need a restart, fix the config file or restart the Gateway. `openclaw doctor` reports undefined member roles and offers to restore missing presets; stop the Gateway first so it can read membership.

#### Sandboxed members

A role with `sandbox: "required"`, such as `guest`, runs that person's exec and file tools in a per-person sandbox. The requirement stays with their sessions, forks, child sessions, and scheduled work. If the sandbox is unavailable, the tools fail instead of running on the host. **Access** and `openclaw doctor` warn when Docker or Podman is unavailable. See [Sandboxing](/gateway/sandboxing).

<Warning>
The sandbox does not cover every execution path. Before you invite someone you do not trust with the machine, review the [sandbox exclusions](/gateway/operator-scopes#sandbox-exclusions).
</Warning>

- Select the [QuickJS Code Mode executor](/tools/code-mode/executors#choose-an-executor). The default Node executor runs cells in the Gateway process.
- Exclude [CLI backends](/gateway/cli-backends) with the role's [modelPolicy](/gateway/operator-scopes#model-policy). Their native tools are not covered.
- Keep these roles off worker profiles, which can receive the agent's shared GitHub identity.
- Do not add `operator.write` or `operator.admin`. They allow direct commands on paired nodes.
- Review shared transcripts and Gateway-brokered GitHub publication. The sandbox does not limit what they reveal or can do.

### Managing remote access

**Account menu**

| Action                      | What it does                                                                                                                                                                                                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Copy claw link**          | Copies the claw's address.                                                                                                                                                                                                                                                                         |
| **Signed-in devices**       | Lists approved owner browsers. **Remove access** disconnects one immediately and lists other devices that also lose access. To restore access, use another approved owner browser or your recovery kit.                                                                                            |
| **Sign out of OpenClaw ID** | Ends the account session and revokes this browser's Gateway tokens. The browser stays approved, so signing in again needs no new approval. If the claw is offline, tokens can stay valid until it processes the sign-out, and an older OpenClaw ID loader can leave the account session signed in. |
| **Unlink from OpenClaw ID** | Takes the claw off OpenClaw ID. See the warning below.                                                                                                                                                                                                                                             |

<Warning>
On v1, unlinking is permanent: every member and device is removed, the address stops working, and no account can use the claw's name again. Conversations and other local data stay. Unlink on the computer that runs the claw, or run `openclaw id unlink`. For v2 behavior and an unreachable Discovery service, see [the CLI reference](/cli/id#unlink).
</Warning>

**Access page.** Open **Remote access** in the sidebar's Users section, or `/access`. It appears for owners and members with `operator.read` while OpenClaw ID is on, so the `viewer` and `guest` presets do not see it. Members see only their own role. In an approved owner browser, use **People** to invite someone, approve or deny requests, change roles, and remove members. Choosing **Review** in **Notifications** opens a request without approving it.

- **End someone's access:** remove them on **Access**. **Settings → Devices** and `openclaw devices list` mark OpenClaw ID browsers, but cannot remove them or revoke their tokens.
- **Member names** come from the OpenClaw ID account, or from the part of the email before the `@`. On their first visit, members can set a name and photo, or do it later in **Settings → Profile**.
- **Move to new keys:** run `openclaw id rebind` with your recovery kit on the computer that runs the claw. Use it for lost or leaked key files, a new computer, or rotation. Devices, people, nodes, and invites stay. It works with remote access off. See [CLI](/cli/id).
- **Recovery kit:** v1 has no owner reset, so store the kit safely. v2 has a [full reset](/cli/id#reset-all-remote-access).

If you upgrade from 2026.12.1, `openclaw update` or `openclaw doctor --fix` removes the old Access plugin from your config. See [Retired Access plugin](/gateway/doctor/config-migrations#retired-access-plugin).

### Join a v2 claw

1. Open the invitation link in the browser you want to use and continue with the invited OpenClaw ID. If you're already signed in, check the account shown before you continue.
2. Compare both groups of four characters with the owner.
3. Wait for the owner to check your account and role in **People → Remote access** and approve. An invitation or sign-in alone gives no access.

Under **Your devices**:

- Save an optional recovery kit. It restores your access until you replace or clear it, the owner removes you, or remote access is reset.
- To add a browser, choose **Use another of my devices** or **Ask the claw owner**. Only the person you choose can approve the code.
- If cancelling a request isn't confirmed, check **Your devices** before starting again.
- Removing a device also removes the devices it approved. Removing an owner device, which you must do from a different owner device, also disconnects its linked tool node, but not separately invited nodes.

Signing out closes the dashboard but keeps the device approved. After a role change, sign in again. After removal or a [full reset](/cli/id#reset-all-remote-access), ask for a new invitation; work that depended on your old access does not restart by itself. If the owner invites you again while you are a member, approval adds the new device and applies the new invitation's role.

### Invite someone who already has a profile

1. On **Access → Invite someone**, choose **Existing person on this claw**. The list shows personal profiles without a linked OpenClaw ID, such as a teammate's Tailscale profile. For a new person, leave **Create a new person** selected.
2. When they ask to join, check **Will join as** on the approval card and approve.

Approval links their OpenClaw ID to that profile, keeps their name and conversations, and assigns the invite's role. The emails do not need to match. If the profile was deleted, merged, or linked elsewhere before approval, the Gateway uses the normal new-member path and explains why on **Access**.

### How the tunnel reaches the Gateway

Only devices on the claw's membership list can connect. You cannot link a claw or move it to new keys over the tunnel.

If the tunnel cannot load on this platform, the Gateway reports remote access as unavailable and keeps running.

Back up these key files. OpenClaw never recreates them for a linked claw:

- `<state dir>/openclaw-id/endpoint.key`
- `<state dir>/openclaw-id/gateway.key`

If status reports `keys_missing` or `key_mismatch`, for example after a restore that skipped them, remote access is off but local use still works. Restore the original files and restart the Gateway, or run `openclaw id rebind` with your recovery kit ([CLI](/cli/id)).

### Owner alerts

Owners get an alert for sign-in requests, join requests, recovery-kit uses, and refused keys. It appears in **Notifications**, through Web Push, and as a chat app direct message to the linked owner. You can approve only on an owner device. See [OpenClaw ID owner alerts](/web/notifications#openclaw-id-owner-alerts).

### Membership

Removing a member or device closes its connections and sessions, revokes its device tokens, and cancels its active runs. Transcripts are kept up to that point.

## Local model lean mode

Lean mode is a troubleshooting override, set with the `experimental.localModelLean` keys and not in Labs. See [Local model lean mode](/gateway/local-models#local-model-lean-mode).

- <a id="why-these-tools" />[Why these tools](/gateway/local-models#why-these-tools)
- <a id="when-to-turn-it-on" />[When to turn it on](/gateway/local-models#when-to-turn-it-on)
- <a id="when-to-leave-it-off" />[When to leave it off](/gateway/local-models#when-to-leave-it-off)
- <a id="enable" />[Enable](/gateway/local-models#enable)

<a id="experimental-does-not-mean-hidden"></a>

## Related

- [Features](/concepts/features)
- [Release channels](/install/development-channels)
