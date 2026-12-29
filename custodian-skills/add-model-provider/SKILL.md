---
name: add-model-provider
description: Add and live-prove a model provider with non-interactive config one-liners, without exposing credentials.
---

# Add a model provider

Never print or persist secret values; credentials enter config only as SecretRefs (env or file source). Never hand-edit config files on disk — every mutation goes through `openclaw config` so it is validated and audited. Every run ends with the observable Prove result or an exact explanation of why it could not be proven.

In-session `config_set`/`config_set_ref` tool actions are policy-blocked for `models.*` and `secrets.*`; use the trusted shell (`exec`) for the commands below. `set_default_model` is the one in-session action allowed to change the default route — it live-tests before saving.

## Gather

```
openclaw config get models --json          # "Config path not found" is normal before first setup
openclaw models list --agent <agentId>     # --agent is required in multi-agent rosters
openclaw models auth list --agent <agentId>
openclaw config schema --json | jq '.properties.models'   # confirm exact provider paths before writing
openclaw plugins list   # OpenAI routes need the codex harness plugin; enable/install NOW, not mid-proof
```

If the harness plugin for the target provider is missing or disabled, remediate here (`openclaw plugins enable codex` or `openclaw plugins install @openclaw/codex`) so the Prove step does not stall on it later; plugin enable is picked up by gateway hot-reload.

Decide the auth contract. A saved profile for the provider (shown by `models auth list`) wins over its environment variable and over a plain config key. If one exists and you are replacing its key, follow Replace a key below. Otherwise, API-key providers take a SecretRef on `models.providers.<id>.apiKey` plus `models.providers.<id>.auth` set to `api-key`, so the configured key wins over saved profiles and environment variables in the default order. Exception: OpenAI image generation with an explicit configured key uses `OPENAI_API_KEY` first when it is set, so keep that variable unset or equal to the configured key. Subscription/OAuth providers (ChatGPT/Codex, Claude subscriptions) use `openclaw models auth login --provider <id>` instead and must not be given an API key path.

## Mutate

API-key example (OpenAI), key staged by the operator in a `0600` file — validate first with `--dry-run`, then write:

```
openclaw config set secrets.providers.openai_key_file --provider-source file --provider-path /path/to/openai.key --provider-mode singleValue --dry-run
openclaw config set secrets.providers.openai_key_file --provider-source file --provider-path /path/to/openai.key --provider-mode singleValue
openclaw config set models.providers.openai.apiKey --ref-provider openai_key_file --ref-source file --ref-id value
openclaw config set models.providers.openai.auth api-key
```

Env-var alternative when the gateway process env carries the key:

```
openclaw config set models.providers.openai.apiKey --ref-provider default --ref-source env --ref-id OPENAI_API_KEY
openclaw config set models.providers.openai.auth api-key
```

Never write a literal key into config, including `env.vars`.

## Replace a key

When the provider already has a saved profile (for example `openrouter:default`), update that profile in place. The Gateway can keep running; no restart is needed.

```
openclaw models auth list --provider openrouter --agent <agentId>
printf '%s\n' "$NEW_KEY" | openclaw models auth paste-api-key --provider openrouter --profile-id openrouter:default --agent <agentId>
```

Pipe the key from where the operator supplied it; never put it on the command line or in a tool message. Setting the key in an environment variable or `env.vars` does not replace a saved profile, and restarting does not change that. Do not search state or config files for keys or test keys found on disk. Then run Prove against a model on that provider.

To change a default model, use the in-session `set_default_model` action (with `agentId` for a non-default agent); it live-tests the route before saving. Do not change defaults with raw config writes.

## Repair

```
openclaw doctor --lint
```

`doctor --lint` can exit `1` for findings: read the report and continue the remaining checks. Ordinary `doctor` and `doctor --non-interactive` can write config/state; do not use them for diagnosis before approval. If a repair is needed, get explicit approval, run `openclaw doctor --fix --non-interactive`, then re-run the Gather reads.

## Prove

Test the configured agent and route. Set `MODEL_REF` to the exact `<provider>/<model>` from that agent’s model list:

```
openclaw agent --agent <agentId> --model "$MODEL_REF" -m "Reply with exactly: PROVIDER-PROOF-OK"
```

Single-agent installs can use the lighter completion test instead — it has no `--agent` flag and fails with "no explicit owner" on multi-agent rosters, so do not retry it there:

```
openclaw infer model run --gateway --model "$MODEL_REF" --prompt "Reply with exactly: PROVIDER-PROOF-OK"
```

Verify the reply and effective provider/model; a fallback route does not prove the requested provider. Record wall time. If its runtime is unavailable, report the blocker and return to Gather before any authorized remediation.

## Report

State the provider added, the SecretRef path written (never the value), the test result with model id and latency, and whether the default model changed. If the test failed, report the exact error and the next command to try.

Further reference: https://docs.openclaw.ai/providers/models and https://docs.openclaw.ai/providers/openai
