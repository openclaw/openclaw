---
summary: "How the secrets tool lets the agent request credentials it never sees"
read_when:
  - You want the agent to obtain an API key without it entering the chat
  - You are answering or debugging a credential request prompt
  - You need the secrets tool schema, storage, or channel behavior
title: "Secrets"
---

`secrets` lets the agent ask you for a credential without seeing it. You type the value into a
masked prompt, and the Gateway saves it in the shared secret store. The value never appears in
the chat, the transcript, or the model's context. The agent gets only the entry's name,
details, and SecretRef.

The tool is on by default in agent sessions, but not in subagent or ACP worker sessions. To
remove it, use tool policy, for example `tools.deny: ["secrets"]`.

## Actions

| Action    | Effect                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `request` | Asks you for a credential and stores it under a name such as `STRIPE_API_KEY`. The agent can suggest `allowedHosts` and a short `reason`.                                |
| `list`    | Shows each entry's name, kind, allowed hosts, injection, and last update, but not secret values. `env` entries do show their value, because agents can read them anyway. |
| `delete`  | Deletes an entry by name. Deleted entries are purged after 30 days.                                                                                                      |

A request waits 15 minutes by default. `timeoutSeconds` accepts 30-3600 seconds. If the agent's
run ends first, the prompt is cancelled.

The agent cannot store a value it already has. You can also add credentials on the
`/settings/secrets` page or with the [`openclaw secrets store` CLI](/cli/secrets).

## Answering a request

The prompt shows which agent and session is asking, the entry name, and the reason. If the entry
already exists, submitting replaces its value. OpenClaw keeps the value exactly as you type it,
including spaces. Skipping the prompt tells the agent that no credential arrived.

Never type a credential into the normal chat composer.

| Where you are                                        | How to answer                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control UI                                           | A prompt above the composer. You can edit the allowed hosts before you submit.                                                                                      |
| iOS, macOS, Android                                  | The same card with a masked field.                                                                                                                                  |
| TUI connected to a Gateway                           | A masked prompt. The host list is read-only. **Skip** declines. Esc closes the prompt, and `/question` reopens it.                                                  |
| Telegram, Discord, and similar                       | A link to the Control UI prompt. A reply in the chat is not accepted. Links need the Control UI and `gateway.publicOrigin`; without them, the request is cancelled. |
| Local mode (`openclaw chat`, `openclaw tui --local`) | Not supported. Run `openclaw secrets store`, or use the Control UI with a running Gateway.                                                                          |

For credentials with several lines, use the CLI's `--value-file`.

<Warning>
Allowed hosts limit where the [egress proxy](#using-a-stored-credential) may send the credential.
List only the exact hosts that need it. An empty list blocks all of them, but config fields can
still use the credential through a SecretRef. Never put a plaintext credential in a command, URL,
log, or chat to work around a missing host.
</Warning>

If the credential was saved but a later refresh fails, do not submit it again. Fix the reported
provider error and run `openclaw secrets reload`.

After saving, the agent sees the entry's current host list, which can differ from the hosts it
suggested.

Creating a request requires `operator.admin` and a live agent run. Answering needs only the
question scope and access to the session.

## Using a stored credential

**In config:** use the returned `ref` wherever a SecretRef is accepted, such as a provider API key
or channel token. For example:
`{ "source": "store", "provider": "default", "id": "STRIPE_API_KEY" }`. If
`secrets.defaults.store` names another provider alias, use that one. OpenClaw refreshes the
affected config after you save. See [Secrets management](/gateway/secrets).

**In commands:** a protected secret reaches commands only through the egress proxy
(`secrets.egressProxy.enabled`). A requested secret is
[`on-request`](/gateway/secrets/secret-store-and-egress#choose-what-each-command-receives): the
agent names it in exec's `secrets`. The command sees a placeholder in an environment variable with
the entry's name. The proxy replaces it with the real value in HTTPS requests to an allowed host.
Do not override or print that variable.

This has limits:

- It works for Gateway-host commands only, not for native harness shell, sandbox, or node
  execution.
- It does not provide SSH or sudo passwords, for example through `sshpass` or `sudo -S`.
- `${secret:NAME}` is not a shell syntax.
- A run uses the credentials that existed at its first command. Start a new run to use a changed
  entry. An entry added after that command works at once when named in `secrets`.
- A background command keeps its access after the turn ends, until the command exits or is stopped.

To give a Gateway command the plaintext value, store it with
[`openclaw secrets store set`](/cli/secrets) and `--kind env`. The agent can read `env` entries,
so use this only when that is acceptable. Sandbox, node, and native harness commands do not
receive them.

## Related

- [Ask user](/tools/ask-user) — structured questions for non-credential decisions. A credential is never a valid answer to one
