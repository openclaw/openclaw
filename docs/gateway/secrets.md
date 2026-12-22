---
summary: "Secrets management: SecretRefs, providers, the shared secret store, and how to remove plaintext credentials"
read_when:
  - Configuring SecretRefs for provider credentials and SQLite auth-profile refs
  - Storing team-wide secrets and environment values in the shared SQLite store
  - Operating secrets reload, audit, configure, and apply safely in production
  - Understanding startup fail-fast, inactive-surface filtering, and last-known-good behavior
title: "Secrets management"
sidebarTitle: "Secrets management"
---

A SecretRef points to a credential in an environment variable, a file, a password manager, or OpenClaw's own store, so that the credential does not have to be in your configuration.

<Note>
SecretRefs are optional for each credential. Plaintext still works.
</Note>

<Warning>
Agents can read plaintext credentials in files they can open, such as `openclaw.json`, `.env`, old auth-profile files, and `agents/*/agent/models.json`. Move every supported credential, then check that `openclaw secrets audit --check` finds none.
</Warning>

## Secrets pages

| Page                                                                             | Read it when                                                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Secrets runtime model](/gateway/secrets/runtime-model)                          | You want to know when secrets are resolved and what agents can see.                         |
| [SecretRef contract and provider config](/gateway/secrets/secretref-contract)    | You are writing a SecretRef or configuring an env, file, exec, or store provider.           |
| [Shared secret store and egress proxy](/gateway/secrets/secret-store-and-egress) | You want to store secrets in OpenClaw, use the egress proxy, or read API keys from files.   |
| [Secrets integration examples](/gateway/secrets/integration-examples)            | You use 1Password, Bitwarden, Vault, pass, or sops, or need secrets for MCP or sandbox SSH. |
| [Secrets operations and behavior](/gateway/secrets/operations)                   | You are migrating, auditing, reloading, or troubleshooting secrets.                         |

## Where each section moved

Links to the old single-page version lead to these pages.

- <a id="runtime-model" />[Runtime model](/gateway/secrets/runtime-model#runtime-model)
- <a id="egress-time-injection-(sentinels)" />[Egress-time injection (sentinels)](/gateway/secrets/runtime-model#egress-time-injection-sentinels)
- <a id="agent-access-boundary" />[Agent-access boundary](/gateway/secrets/runtime-model#agent-access-boundary)
- <a id="active-surface-filtering" />[Active-surface filtering](/gateway/secrets/runtime-model#active-surface-filtering)
- <a id="gateway-auth-surface-diagnostics" />[Gateway auth surface diagnostics](/gateway/secrets/runtime-model#gateway-auth-surface-diagnostics)
- <a id="onboarding-reference-preflight" />[Onboarding reference preflight](/gateway/secrets/runtime-model#onboarding-reference-preflight)
- <a id="secretref-contract" />[SecretRef contract](/gateway/secrets/secretref-contract#secretref-contract)
- <a id="provider-config" />[Provider config](/gateway/secrets/secretref-contract#provider-config)
- <a id="shared-secret-store" />[Shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store)
- <a id="secret-egress-proxy" />[Secret egress proxy](/gateway/secrets/secret-store-and-egress#secret-egress-proxy)
- <a id="traffic-allowlist" />[Traffic allowlist](/gateway/secrets/secret-store-and-egress#traffic-allowlist)
- <a id="file-backed-api-keys" />[File-backed API keys](/gateway/secrets/secret-store-and-egress#file-backed-api-keys)
- <a id="exec-integration-examples" />[Exec integration examples](/gateway/secrets/integration-examples#exec-integration-examples)
- <a id="mcp-server-environment-variables" />[MCP server environment variables](/gateway/secrets/integration-examples#mcp-server-environment-variables)
- <a id="sandbox-ssh-auth-material" />[Sandbox SSH auth material](/gateway/secrets/integration-examples#sandbox-ssh-auth-material)
- <a id="supported-credential-surface" />[Supported credential surface](/gateway/secrets/operations#supported-credential-surface)
- <a id="required-behavior-and-precedence" />[Required behavior and precedence](/gateway/secrets/operations#required-behavior-and-precedence)
- <a id="activation-triggers" />[Activation triggers](/gateway/secrets/operations#activation-triggers)
- <a id="degraded-and-recovered-signals" />[Degraded and recovered signals](/gateway/secrets/operations#degraded-and-recovered-signals)
- <a id="command-path-resolution" />[Command-path resolution](/gateway/secrets/operations#command-path-resolution)
- <a id="audit-and-configure-workflow" />[Audit and configure workflow](/gateway/secrets/operations#audit-and-configure-workflow)
- <a id="one-way-safety-policy" />[One-way safety policy](/gateway/secrets/operations#one-way-safety-policy)
- <a id="legacy-auth-compatibility-notes" />[Legacy auth compatibility notes](/gateway/secrets/operations#legacy-auth-compatibility-notes)
- <a id="control-ui" />[Control UI](/gateway/secrets/operations#control-ui)
- <a id="egress-time-injection-sentinels" />[Egress-time injection (sentinels)](/gateway/secrets/runtime-model#egress-time-injection-sentinels)
- <a id="examples-of-inactive-surfaces" />[Examples of inactive surfaces](/gateway/secrets/runtime-model#examples-of-inactive-surfaces)
- <a id="env" />[env](/gateway/secrets/secretref-contract#env)
- <a id="file" />[file](/gateway/secrets/secretref-contract#file)
- <a id="exec" />[exec](/gateway/secrets/secretref-contract#exec)
- <a id="store" />[store](/gateway/secrets/secretref-contract#store)
- <a id="env-provider" />[Env provider](/gateway/secrets/secretref-contract#env-provider)
- <a id="file-provider" />[File provider](/gateway/secrets/secretref-contract#file-provider)
- <a id="exec-provider" />[Exec provider](/gateway/secrets/secretref-contract#exec-provider)
- <a id="store-provider" />[Store provider](/gateway/secrets/secretref-contract#store-provider)
- <a id="1password" />[1Password](/gateway/secrets/integration-examples#1password)
- <a id="bitwarden-secrets-manager-openclawverbatim568end" />[Bitwarden Secrets Manager (`bws`)](/gateway/secrets/integration-examples#bitwarden-secrets-manager-bws)
- <a id="hashicorp-vault-cli" />[HashiCorp Vault CLI](/gateway/secrets/integration-examples#hashicorp-vault-cli)
- <a id="password-store-openclawverbatim579end" />[password-store (`pass`)](/gateway/secrets/integration-examples#password-store-pass)
- <a id="sops" />[sops](/gateway/secrets/integration-examples#sops)
- <a id="strict-command-paths" />[Strict command paths](/gateway/secrets/operations#strict-command-paths)
- <a id="read-only-command-paths" />[Read-only command paths](/gateway/secrets/operations#read-only-command-paths)
- <a id="audit-current-state" />[Audit current state](/gateway/secrets/operations#audit-current-state)
- <a id="configure-and-apply-secretrefs" />[Configure and apply SecretRefs](/gateway/secrets/operations#configure-and-apply-secretrefs)
- <a id="re-audit" />[Re-audit](/gateway/secrets/operations#re-audit)
- <a id="secrets-audit" />[secrets audit](/gateway/secrets/operations#secrets-audit)
- <a id="secrets-configure" />[secrets configure](/gateway/secrets/operations#secrets-configure)
- <a id="secrets-apply" />[secrets apply](/gateway/secrets/operations#secrets-apply)

## Related

- [Authentication](/gateway/authentication) - auth setup
- [CLI: secrets](/cli/secrets) - CLI commands
- [Vault SecretRefs](/plugins/vault) - HashiCorp Vault provider setup
- [Environment Variables](/help/environment) - environment precedence
- [SecretRef Credential Surface](/reference/secretref-credential-surface) - credential surface
- [Secrets Apply Plan Contract](/gateway/secrets-plan-contract) - plan contract details
- [Security](/gateway/security) - security posture
- [Configuration reference](/gateway/configuration-reference) - where each secrets and env setting is documented
- [Ask user](/tools/ask-user) - asking the operator a non-secret question; never answer it with a credential, use the masked `secrets` tool for those
- [Auth credential semantics](/auth-credential-semantics) - the shared rules for auth profile ordering and runtime credential resolution
