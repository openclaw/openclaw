---
summary: "Run OpenClaw as a multiplayer claw: one shared Gateway for a trusted team, from first setup to an always-on production deployment"
read_when:
  - Setting up OpenClaw for a team or shared workspace
  - Adding teammates to an existing gateway
  - Deciding between a personal claw, one multiplayer claw, or separate gateways
  - Deploying an always-on OpenClaw server for a trusted team
  - Connecting Cloudflare sign-in to Gateway profiles and GitHub identities
  - Operating separate collaboration and release Gateways
title: "Multiplayer"
doc-schema-version: 1
---

A **multiplayer claw** is one Gateway that a whole team shares: a bot in the workspace chat you already use, shared sessions everyone can open and steer in the Control UI, and roles that bound what each person can do. For one person, see [Personal assistant setup](/start/openclaw).

[Quick setup](#quick-setup) gets a team working on any always-on host. [Production deployment](#production-deployment) adds Cloudflare Tunnel and Access, individual sign-in, verified GitHub identity, roles, session sharing between Gateways, and recoverable operations on Linux.

## How we build OpenClaw with OpenClaw

On [team.openclaw.ai](https://team.openclaw.ai), a maintainer starts a task in **New session** with a [managed worktree](/concepts/managed-worktrees). Teammates join and steer it, and someone [owns](/concepts/multi-user#assigning-an-owner) the follow-through. After [diff review](/web/control-ui/chat) and tests, **Publish PR** opens the pull request from the selected [GitHub account](/concepts/user-model#github-connections).

![An OpenClaw development task on our multiplayer claw, with analysis, test results, and a published pull request](https://github.com/user-attachments/assets/b64f4d3a-3988-4f59-ac73-27552b6bdd30)

## One trust boundary

A Gateway is one trust domain. Everyone who can message a tool-enabled agent shares that agent's tool authority, and everyone with operator access shares one control plane. [Roles](/gateway/operator-scopes#named-operator-roles) and session ownership are guardrails, not isolation between adversaries. Keep untrusted code in sandboxes or remote workers.

For mutually untrusted people or organizations, run [one Gateway per tenant](#when-to-split-things-up).

### Participate collaborator policy

Participate lets an explicitly invited collaborator send bounded agent inputs without general operator write authority. For a documentation collaborator, add this under `gateway.roles.definitions`:

```json5
{
  collaborator: {
    sessions: {
      others: "invited",
      maxInvitedAccess: "send",
      invitedPermission: "read-only",
      invitedTools: [
        "read",
        "ls",
        "web_search",
        "web_fetch",
        "tool_search",
        "tool_describe",
        "dispatch_action",
      ],
    },
    scopes: ["operator.sessions.read"],
    agents: ["main"],
  },
}
```

Assign the role, then grant **Participate** on the intended session; the role alone does not grant membership. The session must use Gateway-local OpenClaw execution. Native or CLI runtimes and remote workers cannot enforce this ceiling.

`invitedPermission` defaults to `workspace`. `invitedTools` replaces the default tool list; to add to it instead, use `invitedAlsoAllow`. Both need `maxInvitedAccess`, and setting both is a config error, even if either is empty:

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedPermission: "read-only",
    invitedAlsoAllow: ["browser"],
  },
}
```

- File tools stay inside the session root, even in full mode. This is not an OS sandbox for shell commands: use sandbox isolation for untrusted code.
- Tool policy does not sandbox plugin JavaScript, MCP servers, desktop access, or channel credentials, which may use agent-owned or shared resources.
- Approvals go only to the session creator or an administrator. Exec approvals for `sessions_spawn` children go only to the original creator.
- Widening a role does not widen input that was already accepted or queued.

See [Invited participation](/gateway/operator-scopes#invited-participation) for every field, the default tools, tools that are always denied, sandbox behavior, and **Make permanent…** for one person's grants.

## Before you begin

- A host that stays on: a small VPS, an office Mac, or any [supported install target](/install), with OpenClaw [installed and onboarded](/start/getting-started).
- A chat workspace the team already uses (Discord, Google Chat, Mattermost, Microsoft Teams, Slack, Telegram, ...) - see [Channels](/channels).
- A strong latest-generation model. Shared Gateways see more varied input, and modern models resist [prompt injection](/gateway/security/prompt-injection) better.
- Optional: teammates' GitHub accounts, for verified identity and commit credit.

A [production deployment](#production-deployment) also needs:

- A Linux host with persistent storage, a dedicated service account, and a [supported Node runtime](/install/node). Plan its [storage layout](#optimal-setup) first.
- A Cloudflare-managed domain, a Zero Trust account, and `cloudflared` on the host.
- An identity provider and an explicit policy for who may sign in.
- Model credentials and, if needed, a bot account for your team chat.
- Administrative SSH access, a private secret store, and a backup destination outside the server's failure domain.

## Quick setup

### Step 1: Give the team access to the Gateway

The Gateway binds to loopback by default. Use authenticated ingress instead of a public bind:

- **Tailnet (recommended):** put the host on your tailnet and enable [Tailscale Serve](/gateway/tailscale). With `gateway.auth.allowTailscale`, Control UI sign-in can use each person's Tailscale identity, with no shared secret to distribute.
- **Trusted proxy:** front the Gateway with an identity-aware proxy such as Cloudflare Access - see [Trusted proxy auth](/gateway/trusted-proxy-auth).
- **Shared secret:** token or password auth works for small teams, but everyone uses one owner profile, so there is no per-person attribution - see [Gateway auth settings](/gateway/config-gateway#gateway).

### Step 2: Connect the team chat

Example: a Slack bot, allowed in one team channel, that replies when mentioned:

```json5
{
  channels: {
    slack: {
      enabled: true,
      mode: "socket",
      appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      groupPolicy: "allowlist",
      channels: {
        "<SLACK_CHANNEL_ID>": { requireMention: true },
      },
    },
  },
}
```

Group access is allowlisted per room, and replies require a mention. DMs use pairing: a teammate's first DM returns a code, which you approve with `openclaw pairing approve slack <code>`. For broad or public rooms, add sender allowlists and `contextVisibility` - see [Groups](/channels/groups). To allow the same people across several channels, define an [access group](/channels/access-groups) once and reference it.

### Step 3: Sign the team in to the Control UI

With per-person sign-in, each teammate opens the [Control UI](/web/control-ui) through the ingress from step 1 and gets a durable profile: display name, avatar, and appearance preferences. With Cloudflare Access or Tailscale Serve, GitHub-backed sign-in verifies the account behind the profile - see [User model](/concepts/user-model).

Teammates can also create and import [personal skills](/tools/skills#personal-skills-on-a-shared-gateway) under **Plugins → Skills** without permission to change Gateway configuration. Skills stay personal until explicitly shared.

### Step 4: Work in shared sessions

A conversation that starts in the team channel can continue as a session the whole team can open, steer, and take over. [Multi-user mode](/concepts/multi-user) records an immutable creator, an assignable owner, and everyone who prompted. Assign sessions from the session context menu. [Presence](/concepts/presence) shows who is viewing and typing.

- **Commit credit:** with **Git co-author credit** enabled, commits from a shared session carry `Co-authored-by` trailers for verified participants, and generated pull requests link back to the session.
- **Provider accounts:** teammates can add their own under **Settings → Profile → Connected accounts**. Their new sessions prefer that account; it does not become a Gateway default. Collaborators use the session's selected account, and shared same-provider failover can still apply - see [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).
- **Personal Gateway sessions:** use [Session Share](/plugins/session-share) to let teammates read selected sessions from a personal Gateway without controlling that machine. Viewing requires permission to view others' sessions and does not allow continuing the source session.

### Step 5: Bound what each person can do

Each role in `gateway.roles.definitions` sets which sessions a person can touch, which agents they can use, a maximum set of operator scopes, and whether their new sessions must be sandboxed:

```json5
{
  gateway: {
    roles: {
      default: "guest",
      definitions: {
        maintainer: {
          sessions: { others: "write" },
          agents: ["roboclaw"],
          scopes: ["operator.read", "operator.write", "operator.approvals"],
        },
        guest: {
          sessions: { others: "view" },
          agents: ["roboclaw"],
          scopes: ["operator.sessions.write"],
          sandbox: "required",
        },
      },
    },
  },
}
```

`gateway.roles.default` applies to every authenticated profile without a matching assignment. Set it before you assign roles to people who are not OpenClaw ID members. Without a default, those people keep their existing access and cannot be assigned a role.

Assign roles with the `users.setRole` Gateway method. See [Named operator roles](/gateway/operator-scopes#named-operator-roles) for the full policy and [Permission modes](/gateway/permission-modes) for per-session tool posture. To admit and expire individual outside guests, see [Invite guests](#invite-guests).

With `sessions.others: "view"`, a person can read every shared session, including tool output. Drafts limit session visibility, not access through unsandboxed commands. A role's [required sandbox](/gateway/operator-scopes#sandbox-requirement) blocks that access for covered session commands; [exclusions apply](/gateway/operator-scopes#sandbox-exclusions). With `"invited"`, they see only sessions where the creator or an administrator selects them in an @mention. To combine both, add an invitation ceiling to a `"view"` or `"suggest"` role; the person participates only where invited, up to that ceiling:

```json5 validate=false
{
  sessions: { others: "view", maxInvitedAccess: "send", invitedPermission: "read-only" },
  scopes: ["operator.sessions.read"],
}
```

The person's agent allowlist still applies. With `maxInvitedAccess`, the role's `sandbox: "required"` covers only that person's own sessions: a session they are invited to keeps its own sandbox settings, and they can read its workspace at their level. Without `maxInvitedAccess`, the requirement also covers other people's sessions.

**Guest scopes.** Give guests the session-only `operator.sessions.write` scope, which also permits reading. `operator.read` and `operator.write` are Gateway-wide: they add channel sends, node and computer control, logs, the user directory, and other shared surfaces.

**Guest CLI and TUI.** Guests can use session methods such as `sessions.list` through `openclaw gateway call`, and can connect with `openclaw tui`. Methods that need a Gateway-wide scope, such as `status`, and the TUI's command list and pending approvals stay unavailable. A connection that asks for more scopes is refused once with a scope-upgrade request and then retries with the approved ones. With trusted-proxy auth, set [`gateway.auth.trustedProxy.narrowToDeviceGrant`](/gateway/trusted-proxy-auth#approved-cli-and-tui-grants) to avoid that extra request.

**OpenClaw ID members.** [Members](/concepts/experimental-features#member-roles) use the same profile role on every sign-in route. Invite approval assigns it; afterwards, owners and administrators change it in **Settings → Team → Roles** or with `users.setRole`. Turning on OpenClaw ID installs editable [role presets](/gateway/operator-scopes#openclaw-id-member-roles) without setting a default. Members with no resolvable role or no granted scopes cannot connect. Clearing an assignment falls back to any configured mapping or default.

**Role changes** disconnect the person. Lowering a role also [stops their running work](/concepts/multi-user#lowering-someones-role). A request already admitted may finish. Owner devices keep owner authority.

#### Coding as a guest

A sandbox-required guest can work without an administrator role. With the default `workspaceAccess: "none"`, file and shell tools use a writable private workspace, not the shared agent workspace.

The sandbox contains exec and file tools, not the whole Gateway host. Review the [sandbox exclusions](/gateway/operator-scopes#sandbox-exclusions), including Code Mode, CLI backends, paired-node commands, worker credentials, shared transcripts, and shared GitHub publication.

Local container sandboxes have no network by default. If guests need to clone public repositories or install project dependencies, enable egress for the coding agent:

```json5
{
  agents: {
    entries: {
      roboclaw: {
        sandbox: {
          workspaceAccess: "none",
          docker: { network: "bridge" },
        },
      },
    },
  },
}
```

Egress reaches every destination the container can reach; use a restricted container network for tighter control. It does not grant host execution or inject shared credentials. The root filesystem stays read-only, so use a sandbox image that already has the required runtimes. See [Sandboxing](/gateway/sandboxing#workspace-access).

Guests publish with **Publish PR** from sessions they created, through the shared GitHub account. It opens a pull request by default; for a draft, ask the agent to use `draft: true` on `github_publish`. Updating an existing PR keeps its draft or open state. Publication never merges.

<Warning>
Protect the base branch with GitHub rules so the shared account cannot merge or bypass review. If the checkout's `origin` is the upstream repository, guest branches live there and their pull request workflows receive repository secrets. Point `origin` at a fork owned by the shared account, where GitHub withholds secrets from `pull_request` workflows by default. See [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes).
</Warning>

### Verify the quick setup

- Mention the bot in the allowed team channel and confirm it replies there.
- Open the Control UI as two people: both should see the session, its owner avatar, and each other's presence.
- Have the second person send a short harmless prompt (for example, "Reply with OK") in the shared session and confirm a model response comes back. Seeing the session and presence does not prove the invitee can complete a model turn.
  - No page or sign-in: check browser reachability through the ingress from [Step 1](#step-1-give-the-team-access-to-the-gateway).
  - No session or prompt box: check the invitee's [role](/gateway/operator-scopes#named-operator-roles) and [connection permissions](/web/control-ui/security-model#connection-permissions). A view-only invite passes when the person sees the session and presence but cannot prompt.
  - Prompt fails with a sandbox error: build the [default sandbox image](/gateway/sandboxing/images-and-setup#build-the-default-image) for roles that require sandboxing.
  - Prompt fails with a model or account error: confirm the invitee's account under **Settings → Profile → Connected accounts** or the session's selected account - see [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).
- Run `openclaw security audit` on the host and resolve anything it flags about inbound access or exposure.

### Test roles locally

Roles apply only to people with their own sign-in. A shared token or password signs everyone in as the owner profile, which cannot hold a role. To try roles on one machine, put a password-protected reverse proxy in front of the Gateway. Use test accounts only, and read the warning at the end first.

1. Configure the Gateway for a same-host proxy, with one identity scope grant and one role per test account:

   ```json5
   {
     gateway: {
       bind: "loopback",
       trustedProxies: ["127.0.0.1"],
       controlUi: { allowedOrigins: ["http://127.0.0.1:8080"] },
       auth: {
         mode: "trusted-proxy",
         trustedProxy: {
           userHeader: "x-forwarded-user",
           allowUsers: ["alice@example.test", "bob@example.test"],
           allowLoopback: true,
         },
         identityScopes: {
           "alice@example.test": ["operator.admin"],
           "bob@example.test": ["operator.read", "operator.write"],
         },
       },
       roles: {
         default: "viewer",
         definitions: {
           administrator: {
             sessions: { others: "write" },
             agents: "*",
             scopes: ["operator.admin"],
           },
           member: {
             sessions: { others: "write" },
             agents: "*",
             scopes: ["operator.read", "operator.write"],
           },
           viewer: {
             sessions: { others: "view" },
             agents: "*",
             scopes: ["operator.sessions.read"],
           },
         },
       },
     },
   }
   ```

   Also set `OPENCLAW_GATEWAY_PASSWORD` for the Gateway and your maintenance shell. Trusted-proxy mode does not accept a shared token, and local commands such as `openclaw users list` use this password.

2. Run a proxy that signs people in and passes their name on. This example uses [Caddy](https://caddyserver.com/); create each hash with `caddy hash-password`:

   ```caddy
   {
     admin off
     auto_https off
   }
   http://127.0.0.1:8080 {
     bind 127.0.0.1
     basic_auth {
       alice@example.test <alice-password-hash>
       bob@example.test <bob-password-hash>
     }
     reverse_proxy 127.0.0.1:18789 {
       header_up X-Forwarded-User {http.auth.user.id}
       header_up X-Forwarded-For 192.0.2.10
     }
   }
   ```

   Caddy replaces any `X-Forwarded-User` header the browser sends. The Gateway rejects proxied requests with a loopback client address, so the proxy sends a documentation address (`192.0.2.10`) instead.

3. Sign in as each account through `http://127.0.0.1:8080`. If the Control UI asks to [pair the browser](/gateway/trusted-proxy-auth#control-ui-pairing-behavior), run `openclaw devices approve <requestId>` in the maintenance shell. The first connection creates a profile with the default role. Then assign roles; `users.setRole` takes a profile ID, not an email address:

   ```bash
   openclaw users list --json
   openclaw gateway call users.setRole \
     --params '{"profileId":"<alice-profile-id>","role":"administrator"}' --json
   openclaw gateway call users.setRole \
     --params '{"profileId":"<bob-profile-id>","role":"member"}' --json
   ```

4. Reconnect as each account. A role sets a ceiling and does not grant scopes by itself: Alice gets `operator.admin`, and Bob gets `operator.read` and `operator.write` but cannot use administrator methods.

<Warning>
With `allowLoopback`, the Gateway trusts every process on the host as much as the proxy. A local program can connect straight to the Gateway port, send its own `X-Forwarded-User` and `X-Forwarded-For` headers, and act as any allowed account, including the administrator. The proxy password does not protect that path, and `requiredHeaders` checks only that headers are present.

- Bind the Gateway and the proxy to loopback only.
- List only the proxy's address in `trustedProxies`, and only test accounts in `allowUsers` and `identityScopes`.
- Use a separate state directory with no real sessions, channels, or credentials.
- Do not run it on a shared host or next to programs you do not trust, and stop it when you are done.

For a real team, use an identity-aware proxy on a separate address with `allowLoopback` off. See [Trusted proxy auth](/gateway/trusted-proxy-auth).
</Warning>

## Production deployment

Start with one server. Add a separate release or staging server when it needs different credentials, update timing, or operators. The examples use `team.example.com` for collaboration and `release.example.com` for an optional second Gateway; each needs its own hostname, configuration, and state.

### Optimal setup

- **Keep state off the worktree filesystem.** Put the state directory (`~/.openclaw`, or [`OPENCLAW_STATE_DIR`](/help/environment)) on XFS or ext4. Put managed worktrees on Btrfs with [`worktreeRoot`](/concepts/managed-worktrees#choose-where-worktrees-are-stored), where snapshots make checkouts nearly instant; XFS reflinks also work. See [Filesystem acceleration](/concepts/managed-worktrees#filesystem-acceleration). On a shared Btrfs volume, worktree activity can stall SQLite for seconds, even with [NOCOW](/reference/database-schemas/integrity-and-recovery#btrfs-and-nocow).
- **Keep the whole state directory on one filesystem.** OpenClaw renames files between its subdirectories.
- **Mount with `noatime`.** The default `relatime` adds an access-time write to almost every database read; `lazytime` does not avoid this on Btrfs. Apply it without a restart, then add `noatime` to `/etc/fstab`:

  ```bash
  sudo mount -o remount,noatime /
  ```

- **Choose disks for the databases.** Mirror the state filesystem (RAID1) when you can. Prefer drives with power-loss protection.

To move an existing Btrfs-only host, apply `noatime` first, then:

1. Get block-device space outside Btrfs: a new drive or partition, or space released at the end of the device with `btrfs filesystem resize`.
2. Stop the Gateway and copy the state directory.
3. Mount the new filesystem at the same path.
4. Bind-mount the worktree directories back from Btrfs so recorded worktree paths stay valid.

<Warning>
If the new filesystem uses space released from Btrfs, never grow that Btrfs filesystem again (`btrfs filesystem resize max`): it would overwrite the new filesystem.
</Warning>

### 1. Install under one service account

Complete [Getting started](/start/getting-started) as the account that will run the Gateway:

```bash
openclaw onboard --install-daemon
openclaw gateway status --deep
```

Run every later configuration, backup, and update command as that account. Running setup as root creates a different home and can select a different Gateway. Keep any custom `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, and profile selector in both the service and maintenance environments. On Linux, verify that the user service survives logout; see [Gateway service management](/cli/gateway/service).

Allow SSH only from your administrative network. Keep the Gateway on loopback and do not open TCP 18789 publicly; Cloudflare Tunnel connects outbound and needs no inbound rule.

The examples assume an agent with the ID `assistant`. Use your agent ID consistently in channel bindings and role agent lists. Keep deployment secrets out of `AGENTS.md`, `IDENTITY.md`, and personal instructions.

### 2. Configure the public URL and authenticated ingress

Create an Access application for `team.example.com` before exposing the tunnel. Admit only the administrators who will finish setup, and do not create a public bypass for the Control UI or its WebSocket.

Follow [Cloudflare Tunnel and Access](/gateway/cloudflare-access) to create the tunnel and DNS record. Route only the chosen hostname to the loopback Gateway:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: team.example.com
    service: http://localhost:18789
  - service: http_status:404
```

Protect the tunnel credential file and run `cloudflared` as a service. Keep a private maintenance password in a [SecretRef](/gateway/secrets), available as `OPENCLAW_GATEWAY_PASSWORD` to both the Gateway service and the owning account's CLI. Do not give it to teammates: local password access is the shared owner.

Merge this into the existing configuration, keeping your agents, models, and channels:

```json5
{
  gateway: {
    mode: "local",
    bind: "loopback",
    publicOrigin: "https://team.example.com",
    trustedProxies: ["127.0.0.1", "::1"],
    auth: {
      mode: "trusted-proxy",
      password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
      identityScopes: {
        "admin@example.com": ["operator.admin"],
      },
      trustedProxy: {
        userHeader: "cf-access-authenticated-user-email",
        requiredHeaders: ["cf-access-jwt-assertion"],
        allowLoopback: true,
        deviceAutoApprove: {
          enabled: true,
          scopes: ["operator.read", "operator.write", "operator.approvals", "operator.questions"],
        },
      },
    },
    roles: {
      default: "observer",
      definitions: {
        observer: {
          sessions: { others: "view" },
          agents: [],
          scopes: ["operator.read"],
        },
        member: {
          sessions: { others: "write" },
          agents: ["assistant"],
          scopes: ["operator.read", "operator.write", "operator.approvals", "operator.questions"],
        },
        administrator: {
          sessions: { others: "write" },
          agents: "*",
          scopes: ["operator.admin"],
        },
      },
    },
  },
}
```

Remove any earlier `gateway.auth.token` and `OPENCLAW_GATEWAY_TOKEN`: a shared token is incompatible with trusted-proxy auth. Then validate and activate:

```bash
openclaw config validate --json
openclaw gateway restart
openclaw gateway status --deep
```

`allowLoopback` trusts every local process, not only `cloudflared`. OpenClaw checks the proxy source and that the required headers are present; it does not verify the Access JWT signature here. Do not run hostile workloads with access to this listener. See [Trusted-proxy auth](/gateway/trusted-proxy-auth).

<a id="set-both-url-settings" />

#### Set the public URL once

`gateway.publicOrigin` is the external URL OpenClaw advertises, and the default browser-origin allowlist. Set a bare HTTPS origin with no path, query, or credentials; set a path prefix separately in `gateway.controlUi.basePath`. Without it, the browser can work while the agent has no session links to give out.

Leave `gateway.controlUi.allowedOrigins` unset when the Control UI is served from that origin. Set it only for a different browser policy, such as a separately hosted Control UI. An explicit list replaces the default, so include the public origin too; an empty list does not inherit it. Local and private-network origin rules still apply.

For an existing server missing only this setting (the command refuses to overwrite an existing value):

```bash
openclaw config set gateway.publicOrigin https://team.example.com --expect-current-absent
```

With live config reload enabled, this needs no restart. Browsers on the old origin must reconnect. Give each server its own URL.

If an earlier setup saved an explicit allowlist and you need no other UI origin, run `openclaw config unset gateway.controlUi.allowedOrigins` to follow `publicOrigin`.

### 3. Bootstrap administrators and assign roles

Have the administrator sign in through Access once. This creates their profile with the observer role. From the local maintenance shell, find and promote it:

```bash
openclaw users list --json
openclaw gateway call users.setRole \
  --params '{"profileId":"<administrator-profile-id>","role":"administrator"}' \
  --json
```

The role change closes that person's connections, so reconnect the browser. An administrator needs both the `identityScopes` grant and the administrative role. The local shared owner remains available for maintenance and cannot be assigned a role.

Then extend the Access policy to your team and assign each person the `member` role after their first sign-in. Until then they are observers, who can read visible sessions but cannot start agent work. Never make the default role administrative to bootstrap someone.

The example auto-approves UI devices with non-admin scopes, then limits each person through their role. Omit `deviceAutoApprove` for manual device enrollment, and never add `operator.admin` to it. See [Operator scopes](/gateway/operator-scopes) for narrower roles.

Role assignments are local to each Gateway. On a release Gateway, keep the observer default and assign only a few release operators.

#### Invite guests

To admit outside people for a limited time, use the [Visitor Access plugin](/plugins/reference/visitor-access), available from a source checkout. It manages one dedicated Access allow policy, adds each invited email or verified GitHub account to it, and ends Gateway access when the grant expires (14 days by default) or is revoked.

It requires `gateway.roles.default` to be a restricted guest role:

```json5 validate=false
// Inside gateway.roles
default: "guest",
definitions: {
  guest: {
    sessions: { others: "invited" },
    agents: ["assistant"],
    scopes: ["operator.sessions.write"],
    sandbox: "required",
    accessPolicyPlugin: "visitor-access",
    modelPolicy: {},
  },
},
```

Everyone who resolves to the default role needs a current visitor grant. **Before switching the default**, assign every staff member an explicit role with `users.setRole` or `gateway.roles.assignments.byGithubLogin`.

An administrator then asks the agent to call `visitor_invite` with a GitHub login or email and an optional note, such as a session link. The result includes invitation text for the guest: who invited them, the sign-in address from `gateway.publicOrigin`, the identity to use, the expiry, and the note.

Guests see their own sessions and those where they are a member. The creator or an administrator adds them with an @mention. To revoke access, remove them from the session members. They can change only their own sessions. A public link that someone creates shows only the sanitized transcript.

Guests can create sandboxed sessions on the listed agents and publish pull requests from them. They cannot merge through OpenClaw. Before inviting anyone, review what a required sandbox does not contain in [Named operator roles](/gateway/operator-scopes#named-operator-roles), and [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes).

### 4. Synchronize people with verified GitHub identities

| Responsibility               | Configuration or owner                       |
| ---------------------------- | -------------------------------------------- |
| Who can reach the website    | Cloudflare Access and its identity provider  |
| Which person is signed in    | Verified sign-in and the Gateway profile     |
| What that person may do      | Connection scopes and named operator roles   |
| Which account publishes code | System, agent, or personal GitHub connection |

With the GitHub identity provider in Access, each sign-in updates the person's GitHub login, name, and avatar. See the [User model](/concepts/user-model). GitHub organization members are not imported.

#### Use an OIDC provider without losing existing profiles

OIDC sign-in can keep an existing profile through its verified email. Before changing providers or addresses:

1. Link the new verified address to the existing person from an administrator's maintenance session:

   ```bash
   openclaw users link-email new-address@example.com \
     --to <existing-profile-id> --json
   ```

2. Add the new address to any `gateway.auth.identityScopes` grants the person needs. Linking keeps the profile and role but does not copy scope grants; the administrator above needs a new `["operator.admin"]` entry.
3. Update any Access policy or `trustedProxy.allowUsers` list.
4. Reconnect with the new address, verify the profile, aliases, role, and effective permissions, then retire the old grant.

Do not merge people by display name or copy profile databases between live servers.

For verified GitHub credit through OIDC, configure the `cloudflareAccessOidc` issuer, provider ID, and account-ID claim from [Cloudflare OIDC setup](/gateway/cloudflare-access#verified-github-credit-through-oidc). The provider must verify the linked GitHub account, and Access must forward its numeric account ID; a username is not enough. The claim does not assign a role or change the publishing account.

If admission depends on GitHub organization membership or repository permission, enforce that in Access or the identity provider. An organization policy for the GitHub IdP does not cover a separate OIDC IdP. Revoke existing Access sessions when removal must take effect before they expire.

#### Configure GitHub access for repository work

Install `gh` for the Gateway service account, then open **Settings → Profile → GitHub accounts**:

| Account                  | Used for                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Shared agent account** | Commands, dashboard data, and **Publish PR** for every agent without its own account. Changed by an administrator.                                                              |
| **Give its own account** | One agent only, such as a token limited to a fork. The shared account and other agents stay unchanged.                                                                          |
| **My GitHub**            | Your personal connection, only for publication where you select it. It does not change the shared shell account, verify your sign-in identity, or control Git co-author credit. |

Verify the account before publishing. Verification does not prove write permission to every repository, and managed identity does not rewrite an existing repository's SSH remote or Git network credentials. See [GitHub identity for agent tools](/gateway/config-tools/github-identity).

An optional `gateway.controlUi.github.token` serves GitHub lookups and project discovery. Keep it in a dedicated SecretRef; a process-wide `GH_TOKEN` or `GITHUB_TOKEN` can select a publisher by accident. For Enterprise, set `gateway.controlUi.github.host` to the selected `gateway.github.host`.

### 5. Connect chat and remote clients

- **Chat:** follow [Step 2: Connect the team chat](#step-2-connect-the-team-chat). Website admission does not configure the bot's channel allowlist. To resolve a channel sender to an existing person, use the administrator-attested channel identity links in [User model](/concepts/user-model); matching display names are not enough.
- **CLI and TUI:** browser cookies do not authenticate them. Remote CLI clients need `gateway.remote.edgeAuth` and their own Access login; see [Remote access](/gateway/remote#gateway-behind-an-identity-aware-proxy).
- **Nodes and cloud workers:** use the Access service-token setup in [Cloudflare machine access](/gateway/cloudflare-access#step-4-decide-how-nodes-and-workers-get-in), covering every join, WebSocket, and transfer request. HTTP 302 from `openclaw connect` means Access stopped the request before node pairing. Keep machine credentials out of browser links, and do not bypass Access for the whole Gateway.
- **ChatGPT and Codex:** [MCP Relay](/plugins/mcp-relay#team-gateways) brings a Team Gateway into them. Each grant belongs to the verified person who approves it in this Control UI, never the shared owner or the loopback password. Choose **Read and write** (the default) or **Full role access**, which gives administrators admin access and never exceeds the person's current role. Plugin authors: see [principal-bound remote ingress](/plugins/sdk-gateway-ingress).

### 6. Give widgets a separate sandbox origin

Inline Canvas widgets and MCP Apps use a separate sandbox listener. Behind HTTPS ingress, give it its own hostname:

```json5
{
  mcp: {
    apps: {
      sandboxOrigin: "https://team-sandbox.example.com",
    },
  },
}
```

1. Create a proxied DNS CNAME for `team-sandbox.example.com` pointing to `<tunnel-id>.cfargotunnel.com`. An ingress rule alone does not create it; see Cloudflare's [tunnel DNS routing](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/).
2. Add `team-sandbox.example.com -> http://localhost:18790` to the tunnel ingress before its catch-all rule, using your configured sandbox port if different.
3. Keep this hostname outside the interactive Access application, and route it only to the sandbox listener, never the main Gateway. Do not put other authenticated applications on it.
4. Test a real widget. A healthy chat page does not prove its iframe can load.

Canvas uses this listener even when MCP Apps are off. To enable those, see [MCP Apps](/cli/mcp/apps).

### 7. Share selected sessions from another Gateway

To show release-server conversations on the collaboration server, use [Session Share](/plugins/session-share). On the source, enable the plugin with an explicit group:

```json5
{
  plugins: {
    entries: {
      "session-share": {
        enabled: true,
        config: { share: { groups: ["Team"] } },
      },
    },
  },
}
```

On the receiver, enable the plugin and create a join code:

```bash
openclaw plugins enable session-share
openclaw devices join-code
```

To put a separate machine endpoint in join codes, set `plugins.entries.device-pair.config.publicUrl`. The `device-pair` plugin does not need to be enabled. See [Node onboarding](/nodes/node-host).

On the source, run the node under the source Gateway's account, state directory, and configuration, with exactly the two read-only session commands:

```bash
openclaw connect <join-url> --service \
  --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1
```

Approve the device on the receiver and confirm the two-command allowlist. For relationship filters and **Open original**, add the [optional catalog pair](/plugins/session-share#open-original-on-a-paired-node). Then move the chosen source sessions into the **Team** group.

Subagents and incognito sessions are never shared. Removing the group stops new reads but cannot retract text someone already read. The view is read-only, and an ordinary source session URL still requires source access. Receiver-side `linkGitHubIdentities: true`, set for the paired node ID, shows verified remote GitHub accounts as matching local profiles; it grants no role or ownership.

### 8. Verify the complete flow

Use two real user accounts:

1. As the service owner, run `openclaw config validate --json`, `openclaw gateway status --deep`, and `openclaw security audit`. Resolve unintended exposure.
2. Confirm that an unauthenticated public request meets Access, then sign in and reach a connected Control UI.
3. Confirm distinct profiles for two people, administrator and member behavior, and observer restrictions. Reconnect after changing a role.
4. Ask the agent for links to the current session and another visible one. Open both and check the host. A missing link points to `publicOrigin`, not `allowedOrigins`.
5. Try one model turn, a channel reply, a widget, and a node connection, as used. Check the GitHub account and repository permissions before publishing.
6. If sharing sessions, read one from the receiver, then remove a disposable session from the source group and verify that a fresh read is denied.

## Keep operations recoverable

**One lifecycle owner per installation.** For a normal managed installation, use `openclaw update` and the native Gateway service commands. If an external deployment system owns the service, use only that; do not race it with a second updater, a direct restart, or an in-place source build. Verify the serving version afterwards. See [Updating](/install/updating) and [Restart recovery](/gateway/restart-recovery).

Set each server's update policy explicitly; copied configuration can enable automatic updates. Label each server with `gateway.controlUi.environment`.

**Back up before substantial updates:**

```bash
openclaw backup create --verify
openclaw backup restore <archive.tar.gz> --target <fresh-restore-directory>
```

Restore only stages the data; activating it is a separate offline operation. Protect credentials and keep an off-host copy. Never copy live database or WAL files, or roll a live server back by overwriting its databases with an old snapshot. See [Backups](/install/backups).

**Budget disk and temporary space** for dependencies, builds, SQLite snapshot verification, and backups. Configure temporary space in the service environment, because a large root disk does not help a small `/tmp` quota. On Btrfs, also check metadata allocation and old snapshots, which keep deleted files on disk.

**Rootless Podman sandboxes** can fail with `create keyring: Disk quota exceeded` on a busy host, even with free disk space. Raise the kernel keyring quota on the container host, and save both values in `/etc/sysctl.d/61-openclaw-keyring-quota.conf`:

```bash
sudo sysctl -w kernel.keys.maxkeys=2000 kernel.keys.maxbytes=200000
```

**Monitor** restarts, readiness, channel connectivity, storage, and failed sessions or model calls. Send alerts outside the Gateway.

## Troubleshooting

| Symptom                                                       | Check                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Browser works; agent cannot provide session links             | Set this server's `gateway.publicOrigin`; prepare a new turn after reload.                                         |
| Access succeeds but Gateway rejects the connection            | Check loopback trust, forwarded client addresses, required identity headers, and `allowedOrigins`.                 |
| Administrator signs in as an observer                         | Assign the real profile's administrative role and grant the verified identity `operator.admin`, then reconnect.    |
| OIDC migration creates another person                         | Verify the sign-in email and explicitly link its alias to the existing profile.                                    |
| GitHub login looks right but publication uses another account | Check the system/agent/personal publication selection and repository Git authentication separately.                |
| Chat works but widgets fail                                   | Check the distinct sandbox origin, tunnel port, and absence of an interactive Access challenge on that hostname.   |
| Node join receives HTTP 302                                   | Supply machine Access authentication on every required route.                                                      |
| Shared sessions are missing or names do not link              | Check source group, node account/state, session command allowlist, receiver role, and verified numeric GitHub IDs. |
| Update fails despite free disk                                | Check service temporary-space quota, filesystem metadata, and retained snapshots before retrying.                  |

## When to split things up

- **Separate workspaces or personas** (projects that must not share memory or files): use multiple agents on one gateway - see [Multi-agent routing](/concepts/multi-agent).
- **Mutually untrusted users, customers, or organizations:** use separate gateways, ideally on separate OS users or hosts - see [Security trust model](/gateway/security/trust-model) and [Security](/gateway/security).

## Related

- [Why OpenClaw: working together](/start/why-openclaw#working-together) - the team collaboration surfaces in one place
- [Multi-user mode](/concepts/multi-user) - ownership, participants, and owner filtering in depth
- [Operator scopes](/gateway/operator-scopes) - connection roles, scopes, and role assignment
- [Groups](/channels/groups) - group behavior, mention gating, and context visibility
- [Security](/gateway/security) - the trust model behind the one-boundary rule
