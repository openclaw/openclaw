---
summary: "Ask users to approve plugin tool calls and plugin-owned permission prompts"
title: "Plugin permission requests"
sidebarTitle: "Permission requests"
read_when:
  - You need a plugin hook or tool to ask before a side effect runs
  - You need to configure where plugin approval prompts are delivered
  - You are deciding between optional tools, exec approvals, and plugin approvals
---

Plugin permission requests pause a tool call or plugin-owned operation until a
user approves or denies it. Prompts use the same approval buttons and `/approve`
commands as other OpenClaw approvals.

They do not replace host exec approvals, optional tool allowlists, or Codex's
native permission review.

## Choose the right gate

| Gate                             | Use it when                                                              | What it controls                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Optional tools                   | A tool should not be visible to the model until the user opts in.        | Tool exposure through `tools.allow`.                                                                              |
| Plugin permission requests       | A plugin hook or plugin-owned operation must ask before one action runs. | Runtime approval through `plugin.approval.*`.                                                                     |
| Exec approvals                   | A host command or shell-like tool needs operator approval.               | Host exec policy and durable exec allowlists.                                                                     |
| Codex native permission requests | Codex asks before native shell, file, MCP, or app-server actions.        | Codex app-server or native hook approval handling, routed through plugin approvals when OpenClaw owns the prompt. |
| MCP approval elicitations        | A Codex MCP server requests approval for a tool call.                    | MCP approval responses bridged through OpenClaw plugin approvals.                                                 |

Use optional tools and permission requests together when a sensitive tool needs
opt-in before the model can see it and approval before each action.

## Request approval before a tool call

Most prompts should start in a `before_tool_call` hook, which runs after the
model selects a tool and before OpenClaw executes it:

```typescript
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "deploy-policy",
  name: "Deploy Policy",
  register(api) {
    api.on("before_tool_call", async (event) => {
      if (event.toolName !== "deploy_service") {
        return;
      }

      const environment =
        typeof event.params.environment === "string" ? event.params.environment : "unknown";

      return {
        requireApproval: {
          title: "Deploy service",
          description: `Deploy service to ${environment}.`,
          severity: environment === "production" ? "critical" : "warning",
          allowedDecisions:
            environment === "production"
              ? ["allow-once", "deny"]
              : ["allow-once", "allow-always", "deny"],
          timeoutMs: 120_000,
          onResolution(decision) {
            console.log(`deploy approval resolved: ${decision}`);
          },
        },
      };
    });
  },
});
```

Write prompt text for the person who will approve the action:

- Keep `title` short and action-focused. The Gateway caps it at 80 characters.
- Keep `description` specific and bounded. The Gateway caps it at 512
  characters.
- Include the action, target, and risk. Do not include secrets, tokens, or
  private payloads that should not appear in chat approval surfaces.
- `severity` defaults to `"warning"` when omitted. Use `"critical"` only for
  actions where the wrong decision could cause production damage or data loss.
- If you omit `allowedDecisions`, the default is `["allow-once", "deny"]` without
  `onResolution` and `["allow-once", "allow-always", "deny"]` with it. Pass
  `["allow-once", "deny"]` when persistent trust is unsafe for that action.
- `timeoutMs` defaults to 120000 (2 minutes) and is capped at 600000 (10
  minutes) regardless of the requested value.

## Declare approval scope

Set `requireApproval.scope` when your plugin knows the consequences of an
operation. Scope is typed, optional, and display-only: it helps reviewers
understand the action but never grants permission. Channels never infer scope
from commands, titles, or message text.

For an email to three external recipients, include the destination, total
recipient count, an optional preview, and the audience:

```typescript
requireApproval: {
  title: "Send customer update",
  scope: {
    kind: "message-send",
    target: "email",
    recipientCount: 3,
    recipients: ["alice@example.com", "bob@example.com"],
    audience: "external",
  },
}
```

For a payment, provide the exact decimal amount as a string, its currency, and
the payee or payment system:

```typescript
requireApproval: {
  title: "Pay invoice",
  scope: {
    kind: "payment",
    amount: "49.99",
    currency: "EUR",
    target: "Stripe",
  },
}
```

For an external post, identify its destination and declare its visibility:

```typescript
requireApproval: {
  title: "Publish announcement",
  scope: {
    kind: "external-post",
    target: "github",
    visibility: "public",
  },
}
```

Message audiences can be `internal` or `external`. External-post visibility can
be `public` or `restricted`. Recipient previews contain at most five identities.
Targets and recipient identities are limited to 128 characters, payment amounts
to 40, and currencies to 12. If a sanitized value exceeds its limit, OpenClaw
omits the scope and still shows the prompt.

## Decision behavior

OpenClaw creates a pending approval with a `plugin:` ID, delivers it to the
available approval surfaces, and waits for a decision.

| Decision          | Result                                                                    |
| ----------------- | ------------------------------------------------------------------------- |
| `allow-once`      | The current call continues.                                               |
| `allow-always`    | The current call continues and the decision is passed to the plugin.      |
| `deny`            | The call is blocked with a denied tool result.                            |
| Timeout           | The call is blocked.                                                      |
| Cancellation      | The call is blocked when the run is aborted.                              |
| No approval route | The call is blocked because no connected approval surface can resolve it. |

Any other decision value blocks execution.

OpenClaw does not persist `allow-always` for `before_tool_call.requireApproval`
hooks: it approves the current call and passes the value to `onResolution`. If
your plugin offers `allow-always`, store that trust yourself and document exactly
which future calls it covers.

If the hook also returns `params`, OpenClaw applies those overrides only after
approval. A lower-priority hook can still block the call, but cannot rewrite the
parameters under approval.

`allowedDecisions` limits the buttons and commands shown to the user. If you
send `allow-always` when the request does not offer it, the Gateway rejects
that reply and lists the valid choices. You can still answer the same request
before it expires.

## Route approval prompts

Approval prompts can resolve in local UI surfaces or in chat channels that
support approval handling. To forward plugin approval prompts to explicit chat
targets, configure `approvals.plugin`:

```json5
{
  approvals: {
    plugin: {
      enabled: true,
      mode: "targets",
      agentFilter: ["main"],
      targets: [{ channel: "slack", to: "U12345678" }],
    },
  },
}
```

`approvals.plugin` and `approvals.exec` are independent. Enabling one does not
route prompts for the other.

For Slack decisions, `approvals.plugin.slack` can restrict reviewers without
changing the bot's message access list. The default `approvers` list applies to
all plugin approvals. A `plugins` entry overrides it for one selected native
tool plugin. A tool entry overrides that plugin's
list for one exact tool:

```json5
{
  approvals: {
    plugin: {
      slack: {
        approvers: ["team:T12345678:user:U12345678"],
        plugins: {
          "catalog-tools": {
            approvers: ["team:T12345678:user:U23456789"],
            tools: {
              "create%20issue": {
                approvers: ["team:T12345678:user:U34567890"],
              },
            },
          },
        },
      },
    },
  },
}
```

Only the most specific matching list applies: tool, then plugin, then default.

- **Keys**: use the tool registration's plugin ID, and
  `encodeURIComponent(rawToolName)` for the tool.
- **Reviewer IDs**: use raw `U…`/`W…` user IDs within the selected Slack
  account, or workspace-qualified IDs as shown above. Reviewers from a different
  workspace do not receive approval DMs.
- **Empty list**: denies Slack decisions at that level.
- **No default list**: requests with no matching override use the Slack account's
  `allowFrom` or `defaultTo` authorization. If plugin overrides exist and
  OpenClaw cannot identify the tool's plugin, Slack decisions are denied.

These lists authorize Slack card buttons and `/approve`. Authenticated Gateway
approval clients still use their own scopes. Card buttons work for a listed
reviewer without ordinary bot DM access; typed `/approve` still requires it.

A nonempty list makes Slack deliver the card as a DM to each reviewer, even when
exec approvals and plugin forwarding are off. `approvals.plugin.targets` does not
send Slack cards for those requests. If no card arrives, connect the bot or an
approval-capable Gateway client and retry. Setting reviewers does not itself make
a tool ask for approval.

<Warning>
A tool card can show the plugin-provided title and description even when the
reviewer cannot read the source DM or private channel. Choose reviewers with
that visibility in mind.
</Warning>

Reviewer lists are checked again when a decision arrives. A removed reviewer may
still see an old card but cannot approve it.

When a prompt includes manual approval text, resolve it with one of the offered
decisions:

```text
/approve <id> allow-once
/approve <id> allow-always
/approve <id> deny
```

See [Advanced exec approvals](/tools/exec-approvals#plugin-approval-forwarding)
for the full forwarding model, same-chat approval behavior, native channel
delivery, and channel-specific approver rules.

## Codex native permissions

Codex native permission prompts can also appear as plugin approvals, including
app-server approval requests, the `permission_request` hook relay when enabled,
and MCP tool approvals. See
[Codex native permissions and elicitations](/plugins/codex-harness/permissions#native-permissions-and-mcp-elicitations)
for behavior and fallback rules.

## Troubleshooting

**The tool says plugin approvals are unavailable.** No approval UI or configured
approval route accepted the request. Connect an approval-capable client, use a
channel that supports same-chat `/approve`, or configure `approvals.plugin`.

**`allow-always` appears but the next call prompts again.** OpenClaw does not
store that trust for hooks. Persist it in your plugin after
`onResolution("allow-always")`, or offer only `allow-once` and `deny`.

**`/approve` rejects the decision.** The request restricted
`allowedDecisions`. Use one of the decisions printed in the prompt.

**A Discord, Matrix, Slack, or Telegram prompt routes differently from exec
approvals.** The two use separate config and may use different authorization
checks. Verify `approvals.plugin` and the channel's plugin approval support.

## Related

- [Plugin hooks](/plugins/hooks/tool-policy#tool-call-policy)
- [Building plugins](/plugins/building-plugins#registering-tools)
- [Advanced exec approvals](/tools/exec-approvals#plugin-approval-forwarding)
- [Gateway protocol](/gateway/protocol)
- [Codex native permissions and elicitations](/plugins/codex-harness/permissions#native-permissions-and-mcp-elicitations)
