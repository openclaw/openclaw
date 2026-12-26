---
summary: "What protects a secret while the Gateway runs, what an agent can still read, and which refs must resolve"
read_when:
  - Understanding what SecretRefs protect and what an agent can still read
  - Diagnosing inactive-surface messages or onboarding reference failures
title: "Secrets runtime model"
---

This page explains what happens to secrets while the Gateway runs, what an agent can still read, and which refs must resolve.

## Runtime model

- The Gateway resolves secrets at startup and on reload, then keeps them in memory. Requests do not contact your secret provider, so a provider outage does not affect running work.
- If you rotate a value behind the same SecretRef, run `openclaw secrets reload`.
- One failed secret disables only the feature that uses it, such as one model provider or channel account. Gateway auth failures and invalid config stop startup.
- A feature with a failed ref never falls back to a lower-priority credential.
- Changing a channel credential reconnects that channel or account. A channel you stopped manually stays stopped.
- Combining an OAuth auth profile with a SecretRef is refused.

See [Activation triggers](/gateway/secrets/operations#activation-triggers) for reload rules and [Degraded and recovered signals](/gateway/secrets/operations#degraded-and-recovered-signals) for errors and recovery.

## Egress-time injection (sentinels)

For model-provider credentials backed by SecretRefs, OpenClaw passes a placeholder such as `oc-sent-v2.<authenticated-ciphertext>.end` through its code, logs, and errors. It swaps in the real value just before the request leaves. A request with an unknown placeholder is blocked. Resolved values are also redacted from logs.

This reduces accidental exposure, but it is not process isolation: the real value is still in the Gateway's memory. Environment credentials that are not configured through SecretRefs are not covered.

To turn placeholders off while troubleshooting, set `OPENCLAW_SECRET_SENTINELS=off` (or `0` or `false`). Log redaction and protected store entries keep working.

## Agent-access boundary

SecretRefs keep credentials out of config and generated model files. They do not stop an agent from reading other files. An agent with file or shell tools can read any plaintext credential on disk that it can reach, and tool results and transcripts are not masked.

In production, treat the migration as complete only when:

- Supported credentials use SecretRefs.
- Plaintext copies are gone from `openclaw.json`, auth profiles, `.env`, and generated `models.json` files.
- `openclaw secrets audit --check` is clean.
- Credentials that cannot use SecretRefs are protected by OS or container isolation, or an external credential proxy.

<Warning>
Backups, copied configs, and old generated model files can still hold live secrets. Delete them, or move them where the agent cannot read them.
</Warning>

## Active-surface filtering

A ref must resolve only when its feature is in use. An unresolved ref on an unused feature logs `SECRETS_REF_IGNORED_INACTIVE_SURFACE` and does not block startup or reload.

<Accordion title="Examples of inactive surfaces">

- Disabled channels, accounts, tools, and features.
- Top-level channel credentials that no enabled account inherits.
- Web search keys for providers other than `tools.web.search.provider`. When no provider is set, keys are tried in order until one resolves.
- Sandbox SSH credentials (`agents.defaults.sandbox.ssh.identityData`, `certificateData`, `knownHostsData`, and per-agent overrides), unless the sandbox backend is `ssh` and sandbox mode is not `off`.
- `gateway.remote.token` and `gateway.remote.password`, unless `gateway.mode=remote`, `gateway.remote.url` is set, or `gateway.tailscale.mode` is `serve` or `funnel`. In local mode they are used only when no local or environment credential applies.

</Accordion>

A SecretRef on `gateway.auth.token` or `gateway.auth.password` takes priority over `OPENCLAW_GATEWAY_TOKEN` and `OPENCLAW_GATEWAY_PASSWORD`. The environment values are used only when the config field is absent.

## Gateway auth surface diagnostics

When `gateway.auth.token`, `gateway.auth.password`, `gateway.remote.token`, or `gateway.remote.password` uses a SecretRef, startup and reload log `SECRETS_GATEWAY_AUTH_SURFACE` with the reason and one of these states:

- `active`: the ref is in use and must resolve.
- `inactive`: another credential wins, or remote auth is not in use.

## Onboarding reference preflight

When you choose SecretRef storage in interactive onboarding, OpenClaw checks the ref before saving. On failure it shows the error and lets you retry.

- **Env refs:** the variable name must be valid and the value non-empty.
- **`file`, `exec`, and `store` refs:** the provider must exist and `id` must resolve to the right type.
- **Generated Gateway token:** if `OPENCLAW_GATEWAY_TOKEN` is set, setup saves an `env` ref to it. Otherwise it saves the token in the secret store and writes a `store` ref. Setup reuses an existing store entry, so paired clients keep working.
