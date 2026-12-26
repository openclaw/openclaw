---
summary: "Scripted onboarding and agent setup for the OpenClaw CLI"
read_when:
  - You are automating onboarding in scripts or CI
  - You need non-interactive examples for specific providers
title: "CLI automation"
sidebarTitle: "CLI automation"
---

Use `openclaw onboard --non-interactive` to script setup. It requires `--accept-risk`, because it can write credentials and service config without asking.

| Flag               | Effect on the Gateway                                               |
| ------------------ | ------------------------------------------------------------------- |
| `--install-daemon` | Installs and starts the Gateway service.                            |
| `--skip-daemon`    | Leaves the Gateway stopped. Setup succeeds even if none is running. |
| `--skip-health`    | Writes config only.                                                 |
| none of these      | Needs a compatible Gateway that is already running.                 |

<Note>
`--json` does not imply non-interactive mode. Pass `--non-interactive --accept-risk` explicitly for scripts.
</Note>

## Retry a failed run

A run that is not installing a daemon and finds no Gateway answering prints a
`Fix:` line naming `--install-daemon` and `--skip-health`. Retry with the same
command you started with, drop the options that a second run would apply again,
and pick the retry path you want:

| Drop                       | Why a second run must not repeat it                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--reset`, `--reset-scope` | Reset runs before the health check, so the config you just wrote is already saved. A second reset clears it again, `config+creds+sessions` (the default scope) also deletes session history, and `--reset-scope full` also removes the workspace. |
| `--team`                   | The first run already created the roster. A second run stops with `An agent roster already exists`.                                                                                                                                               |

- **Config only:** remove `--install-daemon` and add `--skip-health`. Leaving a
  daemon opt-out (`--skip-daemon` or `--no-install-daemon`, which behave the
  same) also keeps the service off. `--skip-health` writes config and reports
  success without checking that the Gateway is reachable, so use it only when
  you mean to skip that check.
- **Install the Gateway service:** remove both daemon opt-outs, `--skip-daemon`
  and `--no-install-daemon`, then pass `--install-daemon`. `--skip-daemon` always
  wins over `--install-daemon`, and `--no-install-daemon` cancels it when it
  comes last, so a retry that keeps either may not install the service.

The `Fix:` line is for text output. With `--json`, a run where a daemon opt-out
won, nothing is listening, and the Gateway probe still ran (`--skip-health` not
passed) exits with `ok: true` and `gateway.reachable: false` and prints no retry
hint. A `--skip-health` run does not probe the Gateway, so its success output
omits `gateway.reachable`; a failed JSON run puts recovery text in its `hints`
array when available.

If the hint points at service diagnostics instead, such as
`openclaw gateway status --deep`, the daemon install was attempted rather than
skipped. Run that diagnostic and address what it reports, such as a startup or
configuration error, before deciding whether to retry the service install path.

## Review required plugins

Bundled and official plugins need no consent during setup. Third-party plugins
do, and `--accept-risk` does not give it. Review the plugin's source and
capabilities, then install it before you run onboarding:

```bash
openclaw plugins install <plugin-spec> --accept-capabilities
```

If onboarding stops for a plugin review, do the same for the named plugin and
rerun the command. For a plugin that is installed but not enabled, use
`openclaw plugins enable <plugin-id> --accept-capabilities`. See
[Capability consent](/plugins/manage-plugins#capability-consent).

## Baseline non-interactive example

```bash
openclaw onboard --non-interactive --accept-risk \
  --mode local \
  --auth-choice apiKey \
  --anthropic-api-key "$ANTHROPIC_API_KEY" \
  --secret-input-mode plaintext \
  --gateway-bind loopback \
  --install-daemon \
  --daemon-runtime node \
  --skip-bootstrap \
  --skip-skills
```

Add `--json` for a machine-readable summary.

- `--gateway-port` defaults to `18789`. Only pass it to override that default.
- Local onboarding generates a Gateway secret in token mode by default and
  preserves existing password mode. Use `--gateway-auth password` with
  `--gateway-password <value>` to supply a password explicitly; the password flag
  also selects password mode on its own. Tailscale Funnel requires password mode.
- `--skip-bootstrap` skips creating default workspace files, for automation that pre-seeds its own workspace.
- `--secret-input-mode ref` stores new credentials as env-backed references, in the form `{ source: "env", provider: "default", id: "<ENV_VAR>" }`. Set the provider env var first. Existing references are reused. Existing plaintext is not migrated; to move it, run `openclaw secrets configure --apply`, then `openclaw secrets audit --check`. See [Secrets management](/gateway/secrets).
- In reference mode, `openclaw.json` holds no plaintext gateway token. If `OPENCLAW_GATEWAY_TOKEN` is exported, config refers to that variable. Otherwise setup generates a token and saves it in the secret store; see it with `openclaw secrets store list`.
- In reference mode, explicit `--gateway-password` and `--remote-password` must match `OPENCLAW_GATEWAY_PASSWORD`. `--remote-token` must match `OPENCLAW_GATEWAY_TOKEN`. Otherwise setup fails before it changes anything.

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice openai-api-key \
  --secret-input-mode ref
```

## Provider-specific examples

<AccordionGroup>
  <Accordion title="Anthropic API key example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice apiKey \
      --anthropic-api-key "$ANTHROPIC_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Cloudflare AI Gateway example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice cloudflare-ai-gateway-api-key \
      --cloudflare-ai-gateway-account-id "your-account-id" \
      --cloudflare-ai-gateway-gateway-id "your-gateway-id" \
      --cloudflare-ai-gateway-api-key "$CLOUDFLARE_AI_GATEWAY_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Gemini example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice gemini-api-key \
      --gemini-api-key "$GEMINI_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Mistral example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice mistral-api-key \
      --mistral-api-key "$MISTRAL_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Moonshot example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice moonshot-api-key \
      --moonshot-api-key "$MOONSHOT_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Ollama example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice ollama \
      --custom-model-id "qwen3.5:27b" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="OpenCode example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice opencode-zen \
      --opencode-zen-api-key "$OPENCODE_API_KEY" \
      --gateway-bind loopback
    ```
    Swap to `--auth-choice opencode-go --opencode-go-api-key "$OPENCODE_API_KEY"` for the Go catalog.
  </Accordion>
  <Accordion title="Synthetic example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice synthetic-api-key \
      --synthetic-api-key "$SYNTHETIC_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Vercel AI Gateway example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice ai-gateway-api-key \
      --ai-gateway-api-key "$AI_GATEWAY_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Z.AI example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice zai-api-key \
      --zai-api-key "$ZAI_API_KEY" \
      --gateway-bind loopback
    ```
  </Accordion>
  <Accordion title="Custom provider example">
    ```bash
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice custom-api-key \
      --custom-base-url "https://llm.example.com/v1" \
      --custom-model-id "foo-large" \
      --custom-api-key "$CUSTOM_API_KEY" \
      --custom-provider-id "my-custom" \
      --custom-compatibility anthropic \
      --custom-image-input \
      --gateway-bind loopback
    ```

    `--custom-api-key` is optional; some endpoints do not require auth. If omitted, onboarding checks `CUSTOM_API_KEY` in env. `--custom-provider-id` is optional and auto-derived from the base URL when omitted. `--custom-compatibility` defaults to `openai` (other values: `openai-responses`, `anthropic`).

    For `openai` or `openai-responses`, omit `--custom-model-id` to save the models discovered from `/v1/models` and use the first as the default. Supplying the flag skips discovery. If discovery fails or finds no usable models, rerun with an explicit ID. The `anthropic` example above requires an explicit model ID.

    OpenClaw infers image-input support from known vision model-id patterns (`gpt-4o`, `claude-3/4`, `gemini`, `-vl`/`vision` suffixes, and similar). Add `--custom-image-input` to force it on for an unrecognized vision model, or `--custom-text-input` to force text-only.

    Ref-mode variant, storing `apiKey` as `{ source: "env", provider: "default", id: "CUSTOM_API_KEY" }`:

    ```bash
    export CUSTOM_API_KEY="your-key"
    openclaw onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice custom-api-key \
      --custom-base-url "https://llm.example.com/v1" \
      --custom-model-id "foo-large" \
      --secret-input-mode ref \
      --custom-provider-id "my-custom" \
      --custom-compatibility anthropic \
      --custom-image-input \
      --gateway-bind loopback
    ```

  </Accordion>
</AccordionGroup>

Anthropic setup-token auth remains supported, but OpenClaw prefers Claude CLI reuse when a local Claude CLI login is available. For production, prefer an Anthropic API key.

## Add another agent

`openclaw agents add <name>` creates a separate agent with its own workspace, sessions, and auth profiles. Without flags it starts the interactive wizard. With `--workspace`, `--model`, `--agent-dir`, `--bind`, or `--non-interactive`, it runs non-interactively and requires `--workspace`.

```bash
openclaw agents add work \
  --workspace ~/.openclaw/workspace-work \
  --model openai/gpt-6-astra \
  --bind whatsapp:biz \
  --non-interactive \
  --json
```

Config keys it writes (`agents.entries.*` entry for the new agent id):

- `name`
- `workspace`
- `agentDir`
- `model` (only when `--model` is passed)

Notes:

- Default workspace (when `--workspace` is omitted in the interactive wizard): `~/.openclaw/workspace-<agentId>`.
- `--bind <channel[:accountId]>` is repeatable; add bindings to route inbound messages to the new agent (the wizard can also do this interactively).
- The agent name is normalized to a valid agent id. If creating `main` fails on an
  existing installation, run `openclaw doctor --fix` first.

## Related docs

- Onboarding hub: [Onboarding](/start/onboarding#cli-onboarding)
- Full reference: [CLI Setup Reference](/start/wizard-cli-reference)
- Command reference: [`openclaw onboard`](/cli/onboard)
