---
summary: "Manage expiring visitor grants through one Cloudflare Access email policy."
read_when:
  - You are installing, configuring, or auditing the visitor-access plugin
title: "Visitor Access plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

Manage expiring visitor grants through one Cloudflare Access email policy.

## Distribution

- Package: `@openclaw/visitor-access`
- Install route: source checkout only

## Surface

- Contracts: `tools`

<!-- openclaw-plugin-reference:manual-start -->

## Configuration

Use a [source-built Gateway](/install#from-source) behind [Cloudflare Access](/gateway/cloudflare-access). First [set up staff access](/start/multiplayer#3-bootstrap-administrators-and-assign-roles) and keep the existing staff policy and role assignments. Use a separate policy name for visitors: the first invitation creates the policy if it does not exist.

### Enable the plugin

Give the Gateway service a `CF_API_TOKEN` that can read and write Access policies in the target account. The example uses [environment substitution](/gateway/config-secrets-env#env-var-substitution): the plugin expects a resolved string, not a SecretRef object. Replace the two example IDs with the Cloudflare account and Access application IDs. If you use `plugins.allow`, include `visitor-access`.

```json
{
  "plugins": {
    "entries": {
      "visitor-access": {
        "enabled": true,
        "config": {
          "accountId": "example-account-id",
          "appId": "example-application-id",
          "apiToken": "${CF_API_TOKEN}"
        }
      }
    }
  }
}
```

As an administrator, ask the agent to call `visitor_list`. An empty list is normal before the first invitation. A successful call confirms **read access only**. The token also needs write access for `visitor_invite` to create or update the policy.

Do not change the account, application, policy name, or GitHub identity mapping while grants exist. Revoke them first so the old policy does not keep admitting visitors.

### Set the visitor role

Before changing the default, run `openclaw users list --json` from the maintenance shell. For each staff profile, check `effectiveRole` and `roleSource`. If the source is `default`, [assign a staff role](/start/multiplayer#3-bootstrap-administrators-and-assign-roles) with `users.setRole` or map the verified primary login in `gateway.roles.assignments.byGithubLogin`. Check again before continuing.

Merge this example into the existing roles. Keep staff definitions and assignments, and replace `assistant` with your agent ID. Use the OpenClaw runtime and check [sandbox requirements and exclusions](/gateway/operator-scopes#sandbox-requirement) before switching the default.

```json5
{
  gateway: {
    roles: {
      default: "visitor",
      definitions: {
        visitor: {
          sessions: { others: "invited" },
          agents: ["assistant"],
          scopes: ["operator.sessions.write"],
          sandbox: "required",
          accessPolicyPlugin: "visitor-access",
          modelPolicy: { sourceAgent: "assistant" },
        },
      },
    },
  },
}
```

This role lets visitors start sandboxed sessions and read other people's sessions only by invitation. It requires an explicit [model policy](/gateway/operator-scopes#model-policy). The example allows the agent's primary and fallback models. Review [shared GitHub publication](/start/multiplayer#coding-as-a-guest) before inviting visitors.

### Invite and check access

Ask the agent to call `visitor_invite` with, for example, `{ "email": "guest@example.test", "days": 7 }`. Use the email verified by Access. If `gateway.auth.trustedProxy.allowUsers` is set, it must also admit the visitor. For a GitHub invitation, configure [Cloudflare OIDC](/gateway/cloudflare-access#verified-github-credit-through-oidc) first and supply `github` instead of `email`. The provider must verify the numeric GitHub account ID.

GitHub login lookups use the Gateway's configured GitHub API credential
(`gateway.controlUi.github.token`, or `GH_TOKEN`/`GITHUB_TOKEN`). Rate-limit errors
report the retry/reset time and suggest configuring the credential when absent.

- **Check capacity.** A saved invitation does not reserve a Cloudflare seat. If `accountSeats.status` is `full` or `unknown`, check Cloudflare One overview before promising a new sign-in. Account seats are separate from `maxVisitors`.
- **Send the invitation.** The plugin does not send email. Copy `invitationText` to the visitor. Set [`gateway.publicOrigin`](/start/multiplayer#set-the-public-url-once) and keep the Control UI enabled to include the sign-in address. The URL includes `gateway.controlUi.basePath` when configured.
- **Verify the role.** After sign-in, call `visitor_list` to check the profile and its Gateway access. An invitation does not replace an existing staff role. To cancel just that invitation, call `visitor_revoke` with its `grantId`.

### Plugin settings

Set under `plugins.entries.visitor-access.config`:

| Field            | Type            | Default                       | Meaning                                                                                                        |
| ---------------- | --------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `accountId`      | string          | required                      | Cloudflare account that owns the Access application.                                                           |
| `appId`          | string          | required                      | Cloudflare Zero Trust Access application ID.                                                                   |
| `apiToken`       | string          | required                      | Resolved bearer token for Access policy reads and writes.                                                      |
| `policyName`     | string          | `Visitors (openclaw-managed)` | Exact name of the only policy the plugin manages.                                                              |
| `defaultTtlDays` | integer or null | 14                            | Grant duration in days (0–3650). With `0` or `null`, supply positive `days` or explicitly set `forever: true`. |
| `maxVisitors`    | integer         | 50                            | Maximum distinct targets across recorded grants and the managed policy (1–500). Also limits list page size.    |

`maxVisitors` and `defaultTtlDays` hot-reload without a Gateway restart.

<!-- openclaw-plugin-reference:manual-end -->
