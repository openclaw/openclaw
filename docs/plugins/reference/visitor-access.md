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

GitHub login lookups use the Gateway's configured GitHub API credential
(`gateway.controlUi.github.token`, or `GH_TOKEN`/`GITHUB_TOKEN`). Rate-limit errors
report the retry/reset time and suggest configuring the credential when absent.

## Configuration

Set under `plugins.entries.visitor-access.config`:

| Field            | Default                       | Meaning                                                                                                                                                                                     |
| ---------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountId`      | required                      | Cloudflare account ID; the plugin calls `accounts/{accountId}/access/apps/{appId}/policies`.                                                                                                |
| `appId`          | required                      | Cloudflare Zero Trust Access application ID the visitor policy belongs to.                                                                                                                  |
| `apiToken`       | required                      | Cloudflare API token sent as the bearer credential for Access policy reads and writes.                                                                                                      |
| `policyName`     | `Visitors (openclaw-managed)` | Name of the email policy the plugin creates and reconciles; policies with other names are left untouched.                                                                                   |
| `defaultTtlDays` | 14                            | Grant duration applied when an invite omits `days`. `null` removes the default: invites must pass `days` or `forever: true`. Integer 0-3650.                                                |
| `maxVisitors`    | 50                            | Cap on admitted visitors: an invite of a new target fails once the union of recorded grants and policy-managed targets reaches this value. Also caps visitor-list page size. Integer 1-500. |

```json
{
  "plugins": {
    "entries": {
      "visitor-access": {
        "config": {
          "accountId": "01a08XXXXXXXXXXXXXXXXXXXXXX",
          "appId": "d89XXXXXXXXXXXXXXXXXXXXXX",
          "apiToken": "CF_API_TOKEN",
          "defaultTtlDays": 14,
          "maxVisitors": 50
        }
      }
    }
  }
}
```

`maxVisitors` and `defaultTtlDays` hot-reload without a Gateway restart.

<!-- openclaw-plugin-reference:manual-end -->
