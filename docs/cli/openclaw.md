---
summary: "Set up, configure, and repair OpenClaw by chatting with the built-in OpenClaw setup agent"
read_when:
  - You finished inference setup and want OpenClaw to configure the rest
  - You need to inspect or repair OpenClaw with the local setup agent
  - You are designing or enabling message-channel rescue mode
title: "OpenClaw setup agent"
---

# `openclaw setup`

OpenClaw includes a setup agent that calls itself "OpenClaw". Chat with it to configure and repair
your Gateway, channels, agents, and plugins.

It needs a working model. If you have none, run [`openclaw onboard`](/cli/onboard) first.

## When it starts

- Run `openclaw setup`, or type `/openclaw` in the normal agent TUI.
- `openclaw setup` tests your default model first. If the test fails, an interactive run opens model setup, and a one-shot or JSON run exits and points to `openclaw onboard`.
- `openclaw` without a subcommand opens the normal agent TUI when your config is valid. It starts guided onboarding when there is no config, and classic onboarding with `openclaw doctor` guidance when the config is invalid. Without a terminal, it prints a short message and exits.
- `openclaw onboard --modern` is a compatibility alias.

The greeting shows whether your config is valid, the default agent, the model in use, and whether the
Gateway is reachable. Type `status` for details.

## Read bundled documentation

Ask OpenClaw about setup or behavior without granting file access. Its existing
`openclaw` tool can search public English bundled docs with `docs` and a `query`,
or read a known route with `docs` and a `path` such as `cli/doctor`. Supply exactly
one of those arguments. Results include the public documentation URL.

In the OpenClaw TUI or with `openclaw setup --message`, use:

```text
docs doctor findings
read docs cli/doctor
```

Search returns at most eight matches. A page returns at most 6,000 UTF-16 code
units, with a truncation notice and link when the full text is longer. Only pages
listed in the bundled English navigation are eligible. Unpublished, private,
localized, and symlinked files are not read. Some published pages are web-only
and unavailable in the local bundle.

This lookup never runs repairs, changes settings, reads arbitrary files or skills,
or fetches documentation from the network. The app and web setup chats use the
same bounded tool action; CLI and TUI commands use the same read-only operation.
The normal `openclaw docs <query>` command still searches the live documentation.

## Explain an error without a model

In the OpenClaw TUI, type `explain error:` followed by the error message. If you
can't start the TUI, use the offline flag:

```bash
openclaw setup --explain-error 'OpenClaw config is invalid'
```

This recognizes a small set of errors and suggests one safe next step. It does not run that step,
contact a model, or inspect your installation. Remove tokens, keys, and private values before you
paste.

## Examples

```bash
openclaw setup
openclaw setup --json
openclaw setup --message "models"
openclaw setup --message "validate config"
openclaw setup --message "setup workspace ~/path/to/work" --yes
openclaw setup --message "set default model openai/gpt-5.6" --yes
```

Inside the OpenClaw TUI, ask in your own words or type a command:

```text
status
health
doctor
validate config
setup
setup workspace ~/path/to/work
config get channels.modelByChannel.telegram["team.ops[west]"]
config set gateway.port 19001
config unset agents.defaults.fastModeDefault
config set-ref gateway.auth.token env OPENCLAW_GATEWAY_TOKEN
gateway status
configure gateway
open gateway wizard
restart gateway
agents
create agent work workspace ~/path/to/work
models
configure model provider fireworks
set default model openai/gpt-5.6
channels
channel info slack
connect slack
open channel wizard for slack
configure skills
configure web search
open search wizard
import memory
plugins list
plugins search slack
plugin install openclaw-codex-app-server
talk to work agent
talk to agent for ~/path/to/work
audit
quit
```

## Operations and approval

Reading status, config, and lists needs no approval. Neither does starting a guided setup such as
`connect telegram` or `configure web search`.

Every lasting change needs your approval, or `--yes` for a one-shot command. This includes config
writes, the default model, Gateway start, stop, and restart, new agents, and plugin installs. Answer
with a plain phrase such as "yes", "go ahead", "no", or "not now". Any other reply continues the
conversation and approves nothing.

| Command                         | Good to know                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup`                         | Configures the workspace and Gateway. Keeps your current model.                                                                                                         |
| `config set`, `config unset`    | Validated before saving. `unset` restores the default; setting `null` does not. A saved key or model route is not tested.                                               |
| `set default model <ref>`       | Tests the model before it saves. Add `for agent <id>` to change one agent only.                                                                                         |
| `configure gateway`             | Sets port, bind address, auth, and Tailscale for a local Gateway. Run `restart gateway` to apply it.                                                                    |
| `configure model provider [id]` | Shows how to sign in. In **Settings → Models**, check the Gateway and scope. Choose **Connect** if shown, or **Add account** to see sign-in options.                    |
| `import memory`                 | Copies memory files into the default agent's workspace. For another agent, use the Control UI's [Import Memory page](/web/control-ui/settings#import-assistant-memory). |
| `plugin install`                | Accepts ClawHub, npm, bundled, official, and remote `git:` sources. Sources other than ClawHub need an extra confirmation.                                              |
| `create agent`                  | Uses your current default model. The IDs `openclaw` and `crestodian` are reserved.                                                                                      |

Run these from a terminal instead:

- `openclaw doctor --fix`, for repairs. `doctor` inside the chat only reads.
- `openclaw plugins uninstall <id>`, for a plugin that provides the model you are using.

### Keep secrets out of the chat

Terminal chat input is visible. For channel tokens, search keys, and Gateway passwords, use
`open channel wizard for <channel>`, `open search wizard`, or `open gateway wizard`. These close the
chat and open a terminal wizard with masked input.

Try asking your regular agent “Help me connect Fireworks without changing my default model.”
If the provider needs a plugin, review the install separately. In **Settings → Models**, check
the Fireworks credential source. A shared key or SecretRef can be active even when both commands
below show no accounts. To change that key, rotate it at its source.

An agent can also have its own key. On the Gateway host, replace `AGENT_ID` with the intended
agent's ID and check its accounts. Keep the output out of chat.

```bash
openclaw models auth list --provider fireworks --agent AGENT_ID --json
openclaw models auth order get --provider fireworks --agent AGENT_ID
```

Masked entry can replace an existing key. Continue only if the agent has no saved account
and the Gateway has no shared key or SecretRef for Fireworks.
Run `openclaw models auth paste-api-key --provider fireworks --agent AGENT_ID` and enter the
key at the protected prompt. Other agents can inherit credentials saved for `main`. Saving a
key this way keeps your model selection. Completing a setup wizard can change it.

To [rotate a key](/cli/models#replace-an-api-key), update the credential the agent uses.
Choosing **API key** through **Add account** can replace a shared key. Check the target before saving.
In **Settings → Models**, expand the provider and choose **Replace** beside the saved key.
For multiple keys, use **Set API key → Choose account**. If another service manages the key,
rotate it there.

To use a shared [SecretRef](/gateway/secrets/secretref-contract) instead of pasting a key, run
`configure model provider fireworks` in setup chat. Use the exact path it returns, including
capitalization. If it returns no path, skip this edit.

```text
config set-ref <path> store <id> provider <alias>
```

Use the provider alias and entry name returned by the [secrets tool](/tools/secrets). For a Gateway
environment variable, use `config set-ref <path> env <ENV_VAR>`. Check the active account after approval.
A saved profile or environment key can [take precedence](/auth-credential-semantics#which-credential-a-request-uses)
over the new reference. If the assistant proposes a file or
exec reference that approval can't safely show, OpenClaw asks an administrator to configure it
on the Gateway host. Keep private reference IDs out of ordinary chat.

For local recovery, an operator can type the exact `config set-ref` command in terminal setup
chat. OpenClaw keeps the command out of model requests, hides the private ID and waits for
confirmation. In one-shot setup, omit `--yes` to preview the change. An exact `config set`
on a sensitive path also stays out of the model request.

<Warning>
If you paste a key into the chat as ordinary text, it reaches the model provider and the transcript.
OpenClaw then saves it in the [shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store)
and points the config at that entry.
</Warning>

Replacing a key leaves its previous entry in the store. When nothing uses it, remove it with
`openclaw secrets store rm <NAME>`. If the config write fails after the key was saved, the error names
the entry: reuse it instead of pasting the key again.

### When another agent asks for a change

Your regular agents can ask the setup agent to change settings, install plugins, or create agents.
Whether this needs your approval depends on the session's [permission mode](/gateway/permission-modes)
and [`tools.openclaw.autoApproveChanges`](/gateway/config-tools/built-in-tools#tools.openclaw):

| `autoApproveChanges` | Behavior                                                                              |
| -------------------- | ------------------------------------------------------------------------------------- |
| Unset                | Sessions with Full Access apply permitted changes automatically. Others ask a person. |
| `false`              | Always ask a person, unless the operator selected Full access for this session.       |
| `true`               | Apply changes automatically.                                                          |

<Warning>
Changes to a channel bot's own settings, such as Telegram privacy mode, always ask a person, whatever
this setting or the session's access.

`true`, or an explicit Full Access selection, can authorize changes that enable code execution on the
host, even when the agent's own exec and edit tools are denied.
</Warning>

Approve in the chat that made the request, with the **Allow once** button or
`/approve <id> allow-once|deny`. Replying "yes" does not count. You can also approve in the Control UI
and the OpenClaw apps. Channels with approver settings use those; elsewhere only an owner in
`commands.ownerAllowFrom` can approve.

A plugin install can ask twice: once for a source other than ClawHub, and once for the plugin's
declared capabilities. A person must answer both, even when `autoApproveChanges` is `true`. If the
operator selected Full access for this session, both are accepted automatically, with no approval card.

Some plugins also need `plugins.entries.<id>.hooks.allowConversationAccess`. Local files and marketplace
sources are not accepted.

- Requests expire after 10 minutes. If you still need the change, ask again.
- Stopping the agent's run cancels the request. Steps that already finished stay in place, so check `openclaw agents list` and `status` before you retry.
- Setup wizards need a direct operator session. An agent cannot start one.

### Change history

The Ask OpenClaw page lists recent changes: setup agent operations, Doctor migrations, config writes,
manual edits to `openclaw.json`, and role assignments. It lists changed paths, never secret values. Each category keeps its
latest 50,000 records.

A role change can succeed without a history entry. Check `users.list` for the current role.

To record display-name changes, set `logging.audit.profileChanges` to `true` (default off). This also
needs `logging.audit.enabled`. The names themselves are not stored.

## AI conversation

The setup agent remembers earlier messages in the conversation. It can act only through its own setup
operations: it has no shell, file, or web tools. If a turn fails or times out, the conversation ends;
retrying starts a new one.

`agents.defaults.timeoutSeconds` also limits setup turns.

A request from another agent costs a separate model turn. For routine session or workspace checks, let
that agent use its own tools.

### Supported models

<a id="cli-harness-trust-model" />

API-key models, Codex, and Claude Code can run the setup agent. Gemini CLI and Antigravity cannot: use
a Gemini API key or Vertex AI. Other CLI backends work only when OpenClaw can turn off their built-in
tools.

## Switching to an agent

Leave the setup agent and open the normal TUI:

```text
talk to agent
talk to work agent
switch to main agent
```

To return from the TUI, use `/openclaw`, optionally with a request:

```text
/openclaw
/openclaw restart gateway
```

## Message rescue mode

When your normal agent does not work but a trusted channel such as WhatsApp still receives commands,
repair OpenClaw from there with `/openclaw <request>`.

```text
You, in a trusted owner DM: /openclaw status
OpenClaw: OpenClaw rescue mode. Gateway reachable: no. Config valid: no.
You: /openclaw restart gateway
OpenClaw: Plan: restart the Gateway. Reply /openclaw yes to apply.
You: /openclaw yes
OpenClaw: Applied. Audit entry written.
```

Rescue uses exact commands only. It does not use a model and does not understand natural language.

<Warning>
Treat rescue as remote administration of your Gateway, not as normal chat.
</Warning>

Rescue works only when all of these are true:

- The message is a direct message from an explicit owner. Wildcard senders, open groups, and anonymous channels are refused.
- Sandboxing is off.
- `tools.exec.security` resolves to `full` and `tools.exec.ask` resolves to `off`.

Rules for rescue:

- Changes need `/openclaw yes` within 15 minutes. A newer command cancels the pending one. After a failure, send the command again.
- Plugin install and uninstall, `config unset`, and switching to an agent are not available. Run them locally.
- Every applied change is audited. Secrets are never shown.

If your config still has `systemAgent` or `crestodian` blocks, run `openclaw doctor --fix` to remove
them.

## Gateway methods for model setup

Client apps can run model setup through these methods. All need `operator.admin`.

| Method                    | Purpose                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `openclaw.setup.options`  | List the provider sign-in and key choices without checking local tools.                        |
| `openclaw.setup.detect`   | List the AI access found on the Gateway host.                                                  |
| `openclaw.setup.activate` | Test one choice with a real reply. The model and credential are saved only if the test passes. |

## Related

- [CLI reference](/cli)
- [Setup CLI](/cli/setup)
- [Onboard](/cli/onboard)
- [Doctor](/cli/doctor)
- [TUI](/cli/tui)
- [Sandbox](/cli/sandbox)
- [Security](/cli/security)
