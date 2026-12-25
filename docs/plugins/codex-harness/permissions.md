---
summary: "Native permission decisions, remembered approvals, and MCP elicitation limits"
read_when:
  - You are routing Codex native permission requests through OpenClaw
  - You need the MCP elicitation form and URL limits
title: "Codex native permissions and elicitations"
sidebarTitle: "Permissions and elicitations"
---

How Codex permission requests, forms, and questions reach you. Part of the [Codex harness](/plugins/codex-harness) guide.

## Native permissions and MCP elicitations

When Codex needs approval for a command, file change, or MCP tool, OpenClaw shows the request in its approval flow. For the prompts themselves, see [Plugin permission requests](/plugins/plugin-permission-requests). For app tools, see the [approval decision order](/plugins/codex-native-plugins#approval-decision-order).

Standard Codex tool confirmations have no fields. Custom forms use an approval field named `approve`, `approval`, `allow`, `accept`, or `decision`. A string `enum` or `oneOf` must identify one call in both the value and displayed label, such as `allow_once` and **Allow once**. A verified active tool can also use a Boolean titled **Approve this tool call** or equivalent single-use wording. Its optional description must also express single use, such as **This approval applies to this call only** or **Separate consent is required for future tool calls**. Boolean approval grants one call. Persistent approval requires string choices for both single use and persistence. With a separate duration field, an action-only approval field can contain single-use and denial choices. OpenClaw declines unsupported required fields and omits unrelated optional fields and their defaults.

If a Boolean confirmation stops working after an upgrade, change its approval field to `{"type":"string","enum":["allow_once","deny"]}` and handle `"allow_once"` as approval for the active call. The string field's title and description can use any wording or language. Leave `enumNames` unset or use a matching one-call label for `allow_once`.

- **Allow always** on a native permission request covers only the same tool input and working directory in the same session, for a limited time. Any change asks again. [Command prompts](/plugins/codex-harness/app-server#native-approval-audit-evidence) can also offer a permanent rule.
- A subagent can still ask for command approval after its parent yields. Choose **Allow once** or **Deny** in the original chat. An unanswered request expires, and the command doesn't run.
- When Codex approvals are on (`approvalPolicy` is not `"never"`), OpenClaw doesn't connect Codex's `PermissionRequest` hook, because Codex sends it before its own review. When it is connected and OpenClaw makes no decision, Codex uses its normal approval path; no decision is not an approval.

### MCP forms and URLs

OpenClaw supports the elicitation modes `form`, `openai/form`, and `url`, plus [rich forms](/plugins/codex-harness/native-features#rich-mcp-forms).

| Item                 | Limit                                                                               |
| -------------------- | ----------------------------------------------------------------------------------- |
| Fields               | 12 for each form, shown up to three at a time                                       |
| Choices              | Four for each field                                                                 |
| Text answer          | 4,096 characters                                                                    |
| `openai/imagePicker` | One choice from up to four items (`openai/form` only). Images aren't shown          |
| URL                  | 2,048 characters, HTTP or HTTPS, no credentials, no control or invisible characters |

Fields can be text, `enum` or `oneOf` choices, booleans, numbers, integers, or lists with several choices. OpenClaw checks length, `email`, `uri`, `date`, `date-time`, and number rules before it returns the answer. It declines a form that is over a limit or has an unknown field type.

A form without fields shows **Allow** and **Decline**. A URL is shown as text with **Continue** and **Decline**; OpenClaw never opens it. A late answer can't confirm a request after its turn has ended.

Fields and questions marked `isSecret: true` are asked one at a time in chat, with a warning, and aren't stored. OpenClaw doesn't guess that a field is secret from its name.

### Blocking questions

When OpenClaw's `ask_user` tool is available, OpenClaw turns off Codex's similar `request_user_input`. To keep the Codex tool, set `tools.experimental_request_user_input.enabled` or `features.default_mode_request_user_input` in your Codex configuration.

Questions and forms share one queue for each turn. Answer with a button, in the Control UI, or with your next message.

## Async questions

Models that support `request_user_input_async` can ask a question and keep working. The Control UI shows suggested answers and a text field. A suggestion isn't sent until you submit it. Channels show the question as text, and you reply normally.

Your answer goes to the active turn, or starts a new turn if it has finished. Silence is never approval. The Control UI shows up to 12 questions for each message with four choices each; titles can have 4,096 characters and choices 256. Anything larger appears as plain text.
