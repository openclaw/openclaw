---
summary: "Use the 1Password plugin, bundled skill, or official MCP with OpenClaw"
read_when:
  - You want API keys out of openclaw.json and inside 1Password
  - You run the Gateway headless and need service account auth for op
  - A Homebrew upgrade broke a manual 1Password exec provider
  - You want agents to read, inject, or maintain secrets with 1Password
title: "1Password"
---

OpenClaw works with **1Password** in four independent ways:

| Use                                                       | How                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Keep API keys out of `openclaw.json`                      | The plugin resolves [SecretRef](/gateway/secrets) fields with the `op` CLI.                            |
| Let agents read or inject secrets in their own tasks      | The bundled `1password` skill.                                                                         |
| Use 1Password Environments on a desktop                   | The official 1Password MCP server.                                                                     |
| Let an agent sign in to websites without seeing passwords | [1Password for Claude](https://support.1password.com/1password-claude/) with the `claude-cli` backend. |

## Requirements

- The [1Password CLI](https://developer.1password.com/docs/cli/get-started/)
  (`op`) installed on the Gateway host.
- A 1Password service account for the unattended plugin paths.
- For direct skill workflows, either a service account, desktop app integration,
  or standalone `op signin`.

## Resolve config secrets with the plugin

Set `OP_SERVICE_ACCOUNT_TOKEN` in your shell to the service account's token first.
These commands save it to a file and clear the variable. If the variable is not set,
you get an empty token file:

```bash
openclaw plugins enable onepassword
mkdir -p ~/.openclaw/credentials/onepassword
chmod 700 ~/.openclaw/credentials/onepassword
printf '%s' "$OP_SERVICE_ACCOUNT_TOKEN" > \
  ~/.openclaw/credentials/onepassword/service-account-token
chmod 600 ~/.openclaw/credentials/onepassword/service-account-token
unset OP_SERVICE_ACCOUNT_TOKEN
```

When `OPENCLAW_STATE_DIR` is set, use that directory instead of
`~/.openclaw`. Then generate and apply a SecretRef plan:

```bash
openclaw onepassword secretref setup \
  --openai-id op://Automation/OpenAI/credential \
  --anthropic-id op://Automation/Anthropic/credential \
  --plan-out ./openclaw-1password-secrets-plan.json

openclaw onepassword secretref status
openclaw secrets apply --from ./openclaw-1password-secrets-plan.json --dry-run --allow-exec
openclaw secrets apply --from ./openclaw-1password-secrets-plan.json --allow-exec
openclaw secrets audit --check --allow-exec
openclaw secrets reload
```

Before you apply the plan, `status` should show `prerequisites ready: yes`. After
applying it should show `ready: yes`.

References have the form `op://<vault>/<item>/<field>` or
`op://<vault>/<item>/<section>/<field>`. See the
[plugin guide](/plugins/onepassword) for manual configuration, custom targets,
and the separate audited agent tool.

## The 1password skill for agents

The bundled `1password` skill teaches agents to sign in with `op` and to use
`op run` or `op inject` instead of writing secrets to disk. Use it for tasks the
plugin does not cover, such as creating or rotating an item, or giving a one-off
command a credential.

## Official 1Password MCP server

The official MCP server is a beta for
[1Password Environments](https://developer.1password.com/docs/environments/mcp-server/).
It needs the 1Password desktop app and your approval for each use. It can manage
variable names and mount values into a local process. Secret values are not returned
to the model.

It does not work headless and does not read arbitrary vault items. If it starts
OpenClaw with variables already set, use `env` SecretRefs for them. If the Gateway
should read 1Password itself, use the plugin.

## Browser sign-in with 1Password for Claude

With [1Password for Claude](https://support.1password.com/1password-claude/), Claude requests a login and the 1Password browser extension fills it into the page. The password never reaches the model, the transcript, or OpenClaw. This works when OpenClaw runs the [`claude-cli` backend](/gateway/cli-backends#claude-cli-specifics) with Claude Code's Chrome integration.

Requirements:

- A macOS gateway host with Chrome, the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) connected, the 1Password desktop app, and the 1Password browser extension (both 8.12.28 or later).
- Claude Code signed in to a direct Anthropic plan. Chrome integration is not available through Amazon Bedrock, Google Cloud, or other third-party providers.
- The one-time 1Password connection on the Anthropic side: 1Password for Claude is set up through the Claude desktop app or extension flow described in [1Password's guide](https://support.1password.com/1password-claude/), a macOS beta. On 1Password Business, an administrator must first enable "Allow AI agents to autofill for users" under Policies; Anthropic Team/Enterprise plans also ship with the integration off until an Owner enables it.
- A [CLI backend plugin](/plugins/cli-backend-plugins) that adds `--chrome` to the Claude launch args; the bundled backend does not enable Chrome.
- A person at the gateway host: every credential use shows a 1Password prompt confirmed there (for example with Touch ID). With a restrictive exec policy, OpenClaw also asks for approval of the browser tool calls.

Test it first in an interactive session on the gateway host: run `claude --chrome` and check that the `claude-in-chrome` tools include the credential tools. If they are missing there, OpenClaw cannot use them either.

1Password also fills one-time passcodes. Never send passwords or verification codes through chat. This does not work on headless or remote gateways, because the browser and the approval are both on the gateway host.

## Security notes

- Give the service account access only to the vaults and items OpenClaw needs.
- Never put secret values in `openclaw.json`, logs, or chat.
- Resolved secrets stay in Gateway memory. Config output hides them.
- The plugin never uses the 1Password desktop app, so unattended reads do not
  trigger prompts.
- The plugin refuses an `op` executable that other local accounts can change. This
  also applies to `CLAW_1PASSWORD_OP`.
- One request can resolve at most 32 references. Each read has a
  seven-second limit, and the whole request has 90 seconds.

## Troubleshooting

- `op` is missing: install the CLI on the Gateway host, check that it is on `PATH`,
  or set `CLAW_1PASSWORD_OP` to its absolute path.
- `op` is not trusted: use an executable owned by the current user or root and
  remove group/other write access from the executable and its parent chain.
- Authentication fails: check the plugin token file, its contents, and the
  service account's vault permissions with `openclaw onepassword status`.
- A reference is rejected: include the vault explicitly and use stable vault,
  item, section, and field IDs when names are long or contain unsupported
  1Password reference characters.

### Homebrew command symlinks

A manual exec provider that points to `/opt/homebrew/bin/op` or
`/usr/local/bin/op` fails with `command must not be a symlink`. A versioned
`Caskroom` path works only until the next upgrade. Move to the
[plugin](/gateway/1password#resolve-config-secrets-with-the-plugin), which finds
`op` again after each upgrade.

1. For each credential, note the exact 1Password reference that the old command
   reads. It is often in `args`, not in the SecretRef `id`.
2. Create the plugin token file as shown above.
3. If `onepassword` is already the name of your manual provider, pass
   `--provider-alias <alias>` with an unused name.
4. Generate a plan with explicit targets:

   ```bash
   openclaw onepassword secretref setup \
     --target 'models.providers.anthropic.apiKey=op://Automation/Anthropic/credential' \
     --target 'models.providers.openai.apiKey=op://Automation/OpenAI/credential' \
     --plan-out ./openclaw-1password-secrets-plan.json
   ```

5. Review the plan, then run the status, dry-run, apply, audit, and reload commands
   above.
6. Remove the old provider only after nothing uses it. Check auth profiles and
   channel credentials too.

## Related

- [Secrets](/gateway/secrets)
- [1Password plugin](/plugins/onepassword)
