---
summary: "Use the bundled Vault plugin to resolve SecretRefs from HashiCorp Vault"
read_when:
  - You want OpenClaw to read API keys from HashiCorp Vault
  - You are setting up SecretRefs on a local machine or server
  - You need to configure Vault-backed model provider credentials
title: "Vault SecretRefs"
---

# Vault SecretRefs

The bundled Vault plugin lets OpenClaw resolve `exec` SecretRefs from
HashiCorp Vault at Gateway startup and reload time. OpenClaw stores only Vault
references in config. It never writes the resolved API keys to `openclaw.json`.

For how SecretRefs work, see [Secrets management](/gateway/secrets).

## Before you begin

You need:

- a reachable Vault server
- Vault auth that can produce a client token with read access to the secret
  paths OpenClaw should resolve
- `VAULT_ADDR` and one [auth method](#make-vault-visible-to-the-gateway) in the
  environment that starts the Gateway

The Gateway does not need the Vault CLI.

Enable the bundled plugin before running the `openclaw vault` commands:

```bash
openclaw plugins enable vault
```

## Store a provider key in Vault

OpenClaw defaults to KV v2 mounted at `secret`. If your mount path differs, set
`OPENCLAW_VAULT_KV_MOUNT` before creating SecretRef ids. With the defaults, this
SecretRef id:

```text
providers/openrouter/apiKey
```

reads this Vault field:

```text
secret/data/providers/openrouter -> apiKey
```

One way to create it with the Vault CLI is:

```bash
export OPENROUTER_API_KEY=<openrouter-api-key>
vault kv put secret/providers/openrouter apiKey="$OPENROUTER_API_KEY"
```

Use a scoped client token for OpenClaw, not a root token. For the default KV v2
layout, a minimal policy for model provider keys looks like:

```hcl
path "secret/data/providers/*" {
  capabilities = ["read"]
}
```

## Make Vault visible to the Gateway

Set these variables in the environment that starts OpenClaw:

| Variable                     | Default                                | Use                                             |
| ---------------------------- | -------------------------------------- | ----------------------------------------------- |
| `VAULT_ADDR`                 | required                               | Vault server URL                                |
| `OPENCLAW_VAULT_AUTH_METHOD` | `token`                                | `token`, `token_file`, `jwt`, or `kubernetes`   |
| `VAULT_TOKEN`                | unset                                  | Client token for `token`                        |
| `VAULT_TOKEN_FILE`           | unset                                  | Token file for `token_file`                     |
| `OPENCLAW_VAULT_AUTH_MOUNT`  | method name                            | Vault auth mount for `jwt` or `kubernetes`      |
| `OPENCLAW_VAULT_AUTH_ROLE`   | unset                                  | Vault role, required for `jwt` and `kubernetes` |
| `OPENCLAW_VAULT_JWT_FILE`    | service account token for `kubernetes` | Workload JWT file, required for `jwt`           |
| `VAULT_NAMESPACE`            | unset                                  | Vault namespace                                 |
| `OPENCLAW_VAULT_KV_MOUNT`    | `secret`                               | KV mount path                                   |
| `OPENCLAW_VAULT_KV_VERSION`  | `2`                                    | KV engine version: `1` or `2`                   |

The default auth method reads a client token from `VAULT_TOKEN`:

```bash
export VAULT_ADDR=https://vault.example.com
export VAULT_TOKEN=<vault-client-token>
```

If Vault Agent writes a token sink file, use token-file auth:

```bash
export VAULT_ADDR=https://vault.example.com
export OPENCLAW_VAULT_AUTH_METHOD=token_file
export VAULT_TOKEN_FILE=/vault/secrets/token
```

For a Vault server signed by a private CA, install that CA in the host trust store and set
`NODE_USE_SYSTEM_CA=1`, or point `NODE_EXTRA_CA_CERTS` at a PEM bundle.

For non-interactive JWT auth, use a workload JWT file and a Vault role of type
`jwt`:

```bash
export VAULT_ADDR=https://vault.example.com
export OPENCLAW_VAULT_AUTH_METHOD=jwt
export OPENCLAW_VAULT_AUTH_MOUNT=jwt
export OPENCLAW_VAULT_AUTH_ROLE=openclaw
export OPENCLAW_VAULT_JWT_FILE=/var/run/secrets/tokens/vault
```

The JWT must have an audience that the Vault role accepts. Interactive OIDC browser
login does not work for the Gateway.

For a Gateway that runs as a Kubernetes Pod, use Vault's Kubernetes auth method. The
default JWT file is the standard service account token path:

```bash
export VAULT_ADDR=https://vault.example.com
export OPENCLAW_VAULT_AUTH_METHOD=kubernetes
export OPENCLAW_VAULT_AUTH_ROLE=openclaw
```

Check what the current shell can see. The command reports whether each credential is set, never its value:

```bash
openclaw vault status
openclaw vault status --provider-alias corp-vault  # when you have more than one Vault provider
```

<Warning>
If the Gateway runs as a service, LaunchAgent, systemd unit, scheduled task, or
container, that environment must receive the same Vault variables. `openclaw vault status`
checks only your shell, not a Gateway that is already running.
</Warning>

## Generate and apply a SecretRef plan

Create a plan that maps OpenRouter's model provider API key to Vault:

```bash
openclaw vault setup \
  --plan-out ./vault-secrets-plan.json \
  --openrouter-id providers/openrouter/apiKey
```

Apply and verify the plan:

```bash
openclaw secrets apply --from ./vault-secrets-plan.json --dry-run --allow-exec
openclaw secrets apply --from ./vault-secrets-plan.json --allow-exec
openclaw secrets audit --check --allow-exec
openclaw secrets reload
```

`--allow-exec` is required because the Vault plugin resolves through an exec SecretRef provider.

If the Gateway is not running yet, start it after applying the plan
instead of running `openclaw secrets reload`.

The standalone Vault resolver waits 5 seconds per fetch. To change that limit, set `secrets.providers.vault.env.OPENCLAW_TIMEOUTS` to a JSON **string** such as `'{"plugin.vault.fetch":15000}'`. Replace `vault` with your provider alias. The resolver does not inherit the Gateway environment by default. Allow enough time in that provider’s `timeoutMs` and `noOutputTimeoutMs` for authentication and all reads in the batch.

## Configure more provider keys

`--openai-id`, `--anthropic-id`, and `--openrouter-id` are shortcuts. Combine them in one plan:

```bash
openclaw vault setup \
  --plan-out ./vault-secrets-plan.json \
  --openai-id providers/openai/apiKey \
  --anthropic-id providers/anthropic/apiKey \
  --openrouter-id providers/openrouter/apiKey
```

For other providers, including custom ones you have already configured, use `--provider-key`:

```bash
openclaw vault setup \
  --plan-out ./vault-secrets-plan.json \
  --provider-key local-openai=providers/local-openai/apiKey \
  --provider-key groq=providers/groq/apiKey
```

Each `--provider-key <provider=id>` writes a SecretRef to
`models.providers.<provider>.apiKey`. For custom providers, it does not create
the provider's `baseUrl`, `api`, or `models` settings; configure those first.

Use `--target <path=id>` for any known SecretRef target path:

```bash
openclaw vault setup \
  --target channels.telegram.botToken=channels/telegram/botToken \
  --target models.providers.openai.headers.x-api-key=providers/openai/proxyKey \
  --target auth-profiles:main:profiles.openai.key=providers/openai/apiKey
```

Bare target paths apply to `openclaw.json`. Use
`auth-profiles:<agentId>:<path>` for existing auth profiles.
The path must be a [supported SecretRef target](/reference/secretref-credential-surface).

## SecretRef id format

Vault SecretRef ids use this convention:

```text
<vault-secret-path>/<field>
```

Examples:

| SecretRef id                  | Default KV v2 Vault read           | Returned field |
| ----------------------------- | ---------------------------------- | -------------- |
| `providers/openrouter/apiKey` | `secret/data/providers/openrouter` | `apiKey`       |
| `providers/openai/apiKey`     | `secret/data/providers/openai`     | `apiKey`       |
| `teams/agent-prod/openrouter` | `secret/data/teams/agent-prod`     | `openrouter`   |

The returned Vault field must be a string.

For KV v1, set:

```bash
export OPENCLAW_VAULT_KV_VERSION=1
```

Then `providers/openrouter/apiKey` reads:

```text
secret/providers/openrouter -> apiKey
```

## What OpenClaw stores

Applying a Vault setup plan stores a plugin-managed provider:

```json
{
  "source": "exec",
  "pluginIntegration": {
    "pluginId": "vault",
    "integrationId": "vault"
  }
}
```

Credential fields point at that provider:

```json
{ "source": "exec", "provider": "vault", "id": "providers/openrouter/apiKey" }
```

## Containers and managed deployments

Pass the same [Vault variables](#make-vault-visible-to-the-gateway) to the container.

On Kubernetes, prefer `OPENCLAW_VAULT_AUTH_METHOD=kubernetes` when Vault has Kubernetes auth
configured for the cluster. Use `jwt` only when Vault treats the cluster
as a generic JWT/OIDC issuer. Either is better than a long-lived Vault
token in a Kubernetes Secret. With a Vault Agent sidecar or injector, use `token_file`.

Each Gateway uses one Vault auth environment. If one Gateway must resolve secrets as different
Vault users, configure separate exec providers with their own auth environments, or
run one Gateway per tenant.

## Related

- [Secrets management](/gateway/secrets)
- [`openclaw secrets`](/cli/secrets)
- [Plugin inventory](/plugins/plugin-inventory)
