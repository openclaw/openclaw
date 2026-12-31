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

Use a [source-built Gateway](/install#from-source) behind [Cloudflare Access](/gateway/cloudflare-access). Keep your staff policy separate. The first invitation creates the visitor policy if needed.

### Enable the plugin

Set `CF_API_TOKEN` in the Gateway service environment. Use [environment substitution](/gateway/config-secrets-env#env-var-substitution), not a SecretRef object. Replace the example IDs with your Cloudflare account and Access application IDs. If you use `plugins.allow`, include `visitor-access`.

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

As an administrator, ask the agent to call `visitor_list`. Success, even an empty list, confirms **read access only**. The token also needs write access for `visitor_invite` to create or update the policy.

Revoke all grants before changing the account, application, policy name, or GitHub identity mapping. Otherwise the old policy may still admit visitors.

### Set the visitor role

1. [Set up staff access](/start/multiplayer#3-bootstrap-administrators-and-assign-roles) with a non-visitor default such as `observer`. Assign staff roles with `users.setRole` or map verified primary logins in `gateway.roles.assignments.byGithubLogin`.
2. Run `openclaw users list --json` in the maintenance shell. Proceed only when every staff profile, including each administrator, has the expected non-visitor `effectiveRole` and a `roleSource` of `assigned` or `githubLogin`.
3. Use the OpenClaw runtime and check [sandbox requirements and exclusions](/gateway/operator-scopes#sandbox-requirement). **Change the default last.** Merge these settings without replacing staff roles or assignments. Replace both instances of `assistant` with your agent ID.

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

Visitors can start sandboxed sessions and read others' sessions only by invitation. The required [model policy](/gateway/operator-scopes#model-policy) here allows the agent's primary and fallback models. Review [shared GitHub publication](/start/multiplayer#coding-as-a-guest) before inviting anyone.

### Invite and check access

Enable the Control UI and set [`gateway.publicOrigin`](/start/multiplayer#set-the-public-url-once) to include the sign-in URL in invitations. The URL includes `gateway.controlUi.basePath` when configured. If set, `gateway.auth.trustedProxy.allowUsers` must also admit the visitor.

As an administrator, ask the agent to call `visitor_invite` with one identity and an optional note:

- **Email:** use the address verified by Access, for example `{ "email": "guest@example.test", "days": 7 }`.
- **GitHub:** use `github` instead of `email`. [Cloudflare OIDC](/gateway/cloudflare-access#verified-github-credit-through-oidc) must verify the numeric GitHub account ID. Login lookups use `gateway.controlUi.github.token`, `GH_TOKEN`, or `GITHUB_TOKEN`. Rate-limit errors show when to retry and flag missing credentials.

1. **Check seats.** A grant does not reserve a Cloudflare seat. If `accountSeats.status` is `full` or `unknown`, check Cloudflare One overview. Seats are separate from `maxVisitors`.
2. **Send `invitationText` yourself.** The plugin does not email visitors. The visitor must sign in through Cloudflare with the named account. The URL alone grants nothing.
3. **Verify access.** After sign-in, check the profile and role with `visitor_list`. Invitations never replace existing staff roles. To cancel one grant, call `visitor_revoke` with its `grantId`.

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
