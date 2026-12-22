---
summary: "CLI reference for `openclaw onboard` (interactive onboarding)"
read_when:
  - You want to establish inference, then finish setup with OpenClaw
title: "Onboard"
---

# `openclaw onboard`

Set up OpenClaw step by step. Onboarding connects a model provider, tests it with a real request, and
then sets up the workspace and Gateway.

<CardGroup cols={2}>
  <Card title="Onboarding" href="/start/onboarding" icon="rocket">
    CLI, macOS app, and Linux app first-run setup.
  </Card>
  <Card title="CLI setup reference" href="/start/wizard-cli-reference" icon="book">
    Per-step behavior and what gets written.
  </Card>
  <Card title="CLI automation" href="/start/wizard-cli-automation" icon="terminal">
    Non-interactive flags and scripted setups.
  </Card>
</CardGroup>

## Examples

```bash
openclaw onboard
openclaw onboard --tui
openclaw onboard --classic
openclaw onboard --flow quickstart
openclaw onboard --flow manual
openclaw onboard --agent-name robby
openclaw onboard --import-from hermes --import-source ~/.hermes
openclaw onboard --mode remote --remote-url wss://gateway-host:18789
```

## Flags

### Choose a setup path

| Flag                  | Effect                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--classic`           | Open the full step-by-step wizard. Cannot be combined with `--non-interactive`.                                                                                                             |
| `--flow quickstart`   | Classic wizard with few prompts. Generates a Gateway secret and keeps existing auth settings.                                                                                               |
| `--flow manual`       | Classic wizard with prompts for port, bind address, and secret storage. Alias: `advanced`.                                                                                                  |
| `--flow import`       | Import from another agent into a fresh setup. Use with `--import-from <provider>`, `--import-source <path>`, and `--import-secrets`.                                                        |
| `--tui`               | Finish in the terminal instead of opening the browser.                                                                                                                                      |
| `--mode <mode>`       | `local` (default) or `remote`.                                                                                                                                                              |
| `--modern`            | Compatibility alias for [`openclaw setup`](/cli/setup). Accepts only `--workspace`, `--agent-name`, `--accept-risk`, `--non-interactive`, and `--json`.                                     |
| `--workspace <dir>`   | Agent workspace directory. It can be new, but not a file or a broken symlink.                                                                                                               |
| `--agent-name <name>` | Name of the first agent. The default agent has the ID `main` and introduces itself as Molty.                                                                                                |
| `--team`              | Create a coordinator plus `researcher`, `writer`, and `reviewer` agents. `--agent-name` names the coordinator (default `coordinator`). Local setup only; not with `--classic` or an import. |
| `--reset`             | Remove existing setup first. See [Reset](#reset).                                                                                                                                           |

If agents already exist, `--team` stops and points to `openclaw agents team create`. See
[Choose one agent or a team](/start/onboarding#choose-one-agent-or-a-team).

If an import fails or you cancel it before it is applied, nothing changes. Plugin installation runs
afterward and can be retried. For dry runs, overwrites, and backups, use
[`openclaw migrate`](/cli/migrate).

### Gateway and service

| Flag                                                     | Effect                                                                                                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--gateway-port <port>`                                  | Gateway port.                                                                                                                                                                   |
| `--gateway-bind <mode>`                                  | `loopback`, `tailnet`, `lan`, `auto`, or `custom`.                                                                                                                              |
| `--gateway-auth <mode>`                                  | `token` or `password`. Tailscale Funnel requires `password`.                                                                                                                    |
| `--gateway-token <token>`                                | Token to store as plaintext. Not with `--gateway-token-ref-env`.                                                                                                                |
| `--gateway-token-ref-env <name>`                         | Store the token as a reference to this environment variable, which must be set.                                                                                                 |
| `--gateway-password <value>`                             | Use password mode with this password.                                                                                                                                           |
| `--tailscale <mode>`                                     | `off`, `serve`, or `funnel`.                                                                                                                                                    |
| `--install-daemon`                                       | Install the Gateway service.                                                                                                                                                    |
| `--skip-daemon`, `--no-install-daemon`                   | Do not install the Gateway service.                                                                                                                                             |
| `--daemon-runtime <node\|bun\|standalone>`               | Service runtime (default `node`, recommended). Bun must be 1.4.4 or later with a WAL-reset-safe `node:sqlite`. `standalone` is for the [standalone build](/install/standalone). |
| `--remote-url <url>`                                     | Remote Gateway WebSocket URL.                                                                                                                                                   |
| `--remote-token <token>`, `--remote-password <password>` | Credential for the remote Gateway. Pass one, not both.                                                                                                                          |

### Skip steps and control output

| Flag                              | Effect                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--skip-bootstrap`                | Do not create `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `BOOTSTRAP.md`. Sets `agents.defaults.skipBootstrap: true`.                                    |
| `--skip-channels`                 | Skip channel setup.                                                                                                                                                |
| `--skip-search`                   | Skip web-search setup.                                                                                                                                             |
| `--skip-skills`                   | Skip skills setup.                                                                                                                                                 |
| `--skip-hooks`                    | Skip webhook and hook setup.                                                                                                                                       |
| `--skip-ui`                       | Skip Control UI and TUI prompts.                                                                                                                                   |
| `--skip-health`                   | Do not wait for a healthy Gateway.                                                                                                                                 |
| `--node-manager <npm\|pnpm\|bun>` | Package manager for skills (default `npm`).                                                                                                                        |
| `--suppress-gateway-token-output` | Do not open the Control UI automatically in guided onboarding.                                                                                                     |
| `--json`                          | Print one JSON result. Does not imply `--non-interactive`: without a terminal, also pass `--non-interactive --accept-risk`. Failures return JSON and exit nonzero. |

## Guided flow

Plain `openclaw onboard` does this:

1. Shows the security notice, and offers one agent or a small team when none exists.
2. Asks how to find AI access: **full access** looks for AI apps, keys, and local runtimes; **ask first** asks before looking. The choice is saved as `wizard.accessMode`.
3. Lets you choose a detected connection or any supported provider. **More…** searches all of them.
4. Tests your choice with a real request. Nothing is saved until the test passes. If it fails, choose again.
5. Offers to copy memories from Claude Code, Codex, and Hermes into `memory/imports/` in the workspace. You can also do this later from the Control UI [Memory import page](/web/control-ui/settings#import-agent-memory).
6. Sets up the workspace and Gateway, then recommends plugins and skills for your installed apps. The app names go to your model and ClawHub search. Turn this off with [`wizard.appRecommendations`](/gateway/config-runtime#wizard).
7. Opens the Control UI and gives that browser lasting administrator access. Over SSH or without a display it prints a dashboard URL, with an SSH port-forward command for a loopback Gateway. If the browser does not connect, it continues in the terminal.

**Skip for now** prepares the workspace and Gateway config, then exits without starting the Gateway.
Run `openclaw onboard` again when you are ready to connect a model.

A provider marked **Setup and utility**, such as Apple Foundation Models, is saved as `utilityModel`.
It can run the setup assistant, but choose a primary model before you chat with an agent.

If setup fails after the model test passes, onboarding opens the [OpenClaw setup agent](/cli/openclaw)
so you can finish there. Use the same agent for channels, agents, and plugins.

### Run it again

Running `openclaw onboard` on a configured install offers your current model first. Choosing it only
tests the model. It does not reinstall or restart anything. The test runs outside your workspace, so a
model from a workspace plugin can fail here and still work in the agent.

An existing workspace is kept: the classic wizard asks before it moves one, and non-interactive setup
warns and keeps the current value.

After a manual package upgrade, setup can ask you to migrate the agent database. Stop the Gateway and
running agents, run `openclaw doctor --fix`, and start setup again.

### Bare `openclaw`

In an interactive terminal, `openclaw` without a subcommand starts guided onboarding when there is no
config, classic onboarding with `openclaw doctor` guidance when the config is invalid, and the agent TUI
when the config is valid.

### Remote Gateway

Connect to an existing Gateway with `--mode remote`, or in the classic wizard. The wizard asks for one
**Gateway secret**, whether the Gateway calls it a token or a password. To connect without a secret,
leave it blank and confirm **Continue without a Gateway secret?**. If you change the host, path, or
query, saved credentials are not reused.

If the Gateway must restart, onboarding waits up to 45 seconds. If that expires, your settings are
already saved: check the remote Gateway, then run `openclaw` again. If the error says that the Gateway
did not provide a boot identity, update and restart that Gateway first.

Plaintext `ws://` is accepted for loopback, private IP addresses, `.local`, and Tailnet `*.ts.net`
hosts. For another trusted private DNS name, set `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` in the
environment.

### App recommendations

Onboarding stores its app recommendations so the first agent conversation can offer them. Use these
commands to read or answer the stored offer:

```bash
openclaw onboard recommendations --json
openclaw onboard recommendations acknowledge
openclaw onboard recommendations acknowledge --retry "<failed-id>"
openclaw onboard recommendations refresh
```

| Command           | Effect                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `recommendations` | List pending install IDs with source and tier. Empty once the offer is answered.          |
| `acknowledge`     | Mark the offer answered. `--retry <id...>` keeps failed installs pending for a later run. |
| `refresh`         | Clear the offer so the next onboarding run scans installed apps again.                    |
| `--agent <id>`    | Select the agent. Required when the default agent is ambiguous.                           |

If a ClawHub skill install was interrupted, count it as installed only when
`openclaw skills verify "@owner/slug"` succeeds and its JSON shows
`openclaw.resolution.source: "installed"`. Otherwise keep the ID pending with `--retry`.

## Reset

```bash
openclaw onboard --reset
openclaw onboard --reset --reset-scope full
```

| `--reset-scope`         | Removes                                          |
| ----------------------- | ------------------------------------------------ |
| `config`                | Config only.                                     |
| `config+creds+sessions` | Config, credentials, and sessions (the default). |
| `full`                  | All of the above and the workspace.              |

<Warning>
Classic setup resets **before** it shows its risk prompt, so you cannot decline once you pass
`--reset`. Files move to Trash, but session history is deleted permanently from the database.
</Warning>

- Stop any running Gateway first.
- Non-interactive reset also needs `--accept-risk`.
- Model auth profiles are kept.
- `--reset` cannot be combined with import options.
- The config must be readable and storage must be SQLite. With PostgreSQL, run `openclaw database port --to sqlite` first, or onboard without `--reset`.

To reset without starting onboarding, use [`openclaw reset`](/cli/reset).

## Locale

Interactive onboarding supports `en`, `zh-CN`, and `zh-TW`. It uses the first value set in
`OPENCLAW_LOCALE`, `LC_ALL`, `LC_MESSAGES`, then `LANG`, and falls back to English.

```bash
OPENCLAW_LOCALE=zh-CN openclaw onboard
```

## Non-interactive setup

`--non-interactive` requires `--accept-risk`, which acknowledges that agents are powerful and full
system access is risky.

If setup would replace a working provider credential, it saves the new one inactive and prints a
`models auth activate` command. Run that command to switch.

Pass credentials with these flags or with [`openclaw models auth`](/cli/models#auth-profiles). Do not
write `auth-profiles.json` or the database directly.

### Required external plugins

`--accept-risk` does not approve plugin capabilities. If your choice needs an external plugin that
requires a review, onboarding stops. Review and install the plugin first, then rerun. For the Codex
runtime used by OpenAI:

```bash
# After reviewing the plugin and its declared capabilities:
export OPENAI_API_KEY="your-provider-key"
openclaw plugins install codex --accept-capabilities
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice openai-api-key \
  --secret-input-mode ref
```

If the plugin is installed but not enabled, use
`openclaw plugins enable <plugin-id> --accept-capabilities`. See
[Capability consent](/plugins/manage-plugins#capability-consent) and the
[automation guide](/start/wizard-cli-automation#review-required-plugins).

### Custom providers

<a id="provider-setup-examples" />

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice custom-api-key \
  --custom-base-url "https://llm.example.com/v1" \
  --custom-model-id "foo-large" \
  --custom-api-key "$CUSTOM_API_KEY" \
  --custom-compatibility openai
```

| Flag                            | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--custom-base-url <url>`       | Base URL of the endpoint.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--custom-model-id <id>`        | Model to use. Without it, OpenAI-compatible setup reads the endpoint's `/models` list and uses the first model as the default. Required for `anthropic`, and when the endpoint cannot list its models.                                                                                                                                                                                                                                  |
| `--custom-provider-id <id>`     | Provider ID. Derived from `--custom-base-url` as `custom-<host>[-<port>]` (falling back to `custom`); ids are lowercased, characters other than letters, digits, and hyphens collapse to `-`, edge hyphens are trimmed while internal hyphens are kept, and ids without letters or digits are rejected. Same-URL entries under the requested id or suffixes are reused; free explicit ids win; otherwise taken ids get `-2`, `-3`, etc. |
| `--custom-api-key <key>`        | API key. Falls back to `CUSTOM_API_KEY`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `--custom-no-auth`              | The endpoint needs no key. Works only with `openai` compatibility, and not with `--custom-api-key`.                                                                                                                                                                                                                                                                                                                                     |
| `--custom-compatibility <mode>` | `openai` (default), `openai-responses` (for endpoints with `/v1/responses` only), or `anthropic`.                                                                                                                                                                                                                                                                                                                                       |
| `--custom-image-input`          | The model accepts images. Common vision models are detected automatically.                                                                                                                                                                                                                                                                                                                                                              |
| `--custom-text-input`           | The model accepts text only.                                                                                                                                                                                                                                                                                                                                                                                                            |

In interactive setup you can also choose **Unknown (detect automatically)**, which tests the endpoint to find the compatibility mode.

With `--reset`, supply the key again. A key stored only in the config you are resetting is rejected
before anything is removed.

### Provider examples

LM Studio:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice lmstudio \
  --custom-base-url "http://localhost:1234/v1" \
  --custom-model-id "qwen/qwen3.5-9b" \
  --lmstudio-api-key "$LM_API_TOKEN"
```

Ollama. `--custom-base-url` defaults to `http://127.0.0.1:11434`, and `--custom-model-id` is optional.
Cloud model IDs such as `kimi-k2.6:cloud` also work:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice ollama \
  --custom-base-url "http://ollama-host:11434" \
  --custom-model-id "qwen3.5:27b"
```

An existing `llama-server`. The key is optional and falls back to `LLAMA_SERVER_API_KEY`. Use
`--auth-choice llama-cpp` for the managed local server instead. See [llama.cpp](/plugins/llama-cpp):

```bash
openclaw onboard --non-interactive --accept-risk \
  --auth-choice llama-cpp-existing-server \
  --custom-base-url "http://127.0.0.1:8080/v1" \
  --custom-model-id "my-model" \
  --llama-server-api-key "$LLAMA_SERVER_API_KEY"
```

<a id="z-ai-endpoint-choices" />

Z.AI. `zai-api-key` detects the best endpoint and model for your key. To choose one yourself, use
`zai-coding-global`, `zai-coding-cn`, `zai-global`, or `zai-cn`:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice zai-coding-global \
  --zai-api-key "$ZAI_API_KEY"
```

Mistral:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice mistral-api-key \
  --mistral-api-key "$MISTRAL_API_KEY"
```

Arcee AI. Install the `arcee` plugin first. Use `--auth-choice arceeai-openrouter` with
`--openrouter-api-key` to connect through OpenRouter:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice arceeai-api-key \
  --arceeai-api-key "$ARCEEAI_API_KEY"
```

Cloudflare AI Gateway also needs `--cloudflare-ai-gateway-account-id <id>` and
`--cloudflare-ai-gateway-gateway-id <id>`.

<a id="additional-non-interactive-flags" />

To use a provider token, pass `--auth-choice token` with these flags:

| Flag                            | Description                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--token-provider <id>`         | Token provider id issuing the token                                                                                         |
| `--token <token>`               | Token value for model authentication                                                                                        |
| `--token-profile-id <id>`       | Auth profile id (default `<provider>:manual`; some provider-owned flows use their own default, such as `anthropic:default`) |
| `--token-expires-in <duration>` | Optional token expiry duration (e.g. `365d`, `12h`)                                                                         |

### Store secrets as references

`--secret-input-mode ref` stores references to environment variables instead of plaintext. Set the
matching environment variable first, or setup fails before it changes anything:

| Flag or credential                        | Environment variable                                  |
| ----------------------------------------- | ----------------------------------------------------- |
| Provider key                              | The provider's variable, for example `OPENAI_API_KEY` |
| Custom provider key                       | `CUSTOM_API_KEY`                                      |
| `--gateway-password`, `--remote-password` | `OPENCLAW_GATEWAY_PASSWORD`                           |
| `--remote-token`                          | `OPENCLAW_GATEWAY_TOKEN`                              |

Existing plaintext credentials are not converted. Run `openclaw secrets configure --apply`, then
`openclaw secrets audit --check`. See [Secrets management](/gateway/secrets).

<a id="interactive-ref-mode" />

In interactive setup, choose **Use secret reference**, then an environment variable or a configured
`file` or `exec` provider. Onboarding checks that the reference resolves before it saves it.

### Gateway auth (non-interactive)

Without auth flags or an existing credential, onboarding generates a token and stores it in
`gateway.auth.token`. Run `openclaw dashboard` to open the Control UI. Existing password and
[trusted-proxy](/gateway/trusted-proxy-auth) settings are kept unless you select another mode.

```bash
export OPENAI_API_KEY="your-provider-key"
export OPENCLAW_GATEWAY_TOKEN="your-token"
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice openai-api-key \
  --secret-input-mode ref \
  --gateway-auth token \
  --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN
```

- The `--gateway-*` credential flags are for local setup. In remote mode, use `--remote-token` or `--remote-password`.
- Tailscale Funnel does not work with trusted-proxy auth. Pass `--gateway-auth password`.
- `--install-daemon` stops if a token reference cannot be resolved, or if both a token and a password are set and `gateway.auth.mode` is not.
- Remote onboarding writes only connection settings. It installs no plugins.

### Local gateway health

Onboarding waits for a reachable local Gateway before it succeeds. Use one of these:

- `--install-daemon` to install and start the service. On Windows this uses a Scheduled Task, or a Startup-folder item if task creation is denied.
- A Gateway that is already running, for example `openclaw gateway run`.
- `--skip-daemon` to check once. Setup succeeds if no Gateway is listening, but fails if one is listening and unhealthy.
- `--skip-health` to skip the check.

## Common follow-up commands

```bash
openclaw dashboard
openclaw channels add
openclaw configure
openclaw agents add <name>
```

To change the model provider or its sign-in, run `openclaw onboard` again.

## Related

- [CLI reference](/cli)
- [`openclaw setup`](/cli/setup) — the setup agent, for configuration after a model works
