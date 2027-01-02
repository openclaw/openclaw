---
summary: "SecretRefs, the protected store, egress sentinels, and the custody limits of each"
title: "Secrets"
read_when:
  - You are moving credentials behind SecretRefs or an external vault
  - You need to know what keeps a credential out of model context, and what does not
  - You are comparing OpenClaw's secret custody with another harness
---

Every supported credential field takes a [SecretRef](/gateway/secrets): `env`, `file`, `exec` (this is how 1Password, Vault, Bitwarden, and sops plug in), or the shared store. If one credential cannot be resolved, the Gateway can still start. Only the provider, channel account, or plugin route that uses it becomes unavailable, and nothing falls back to a different credential. [`doctor`](/cli/doctor) and `status` name each one with a redacted reason. Failures in Gateway sign-in credentials and invalid secret configuration still prevent startup.

To give the agent a credential without showing it the value, choose the protected **secret** kind under **Settings → Secrets** in the [Control UI](/web/control-ui). The agent sees a placeholder, called a sentinel. On supported outbound paths, OpenClaw replaces it with the real value; an unrecognized sentinel is refused. The opt-in [egress proxy](/gateway/secrets) does this only for the hosts bound to that secret. The agent can also [ask for a secret](/tools/secrets), and the value you submit stays out of the conversation. Entries stored as agent-readable environment values have no such protection.

A leaked sentinel does not reveal the credential. It does not stop misuse of a service the agent may call, and that service can reflect the credential back. Destination trust and host isolation still matter.

```mermaid actions={true} placement="top-right"
flowchart LR
  OPR["Operator"] -->|"Settings: Secrets, protected secret kind"| STORE["Protected store"]
  AGT["Agent context"] -.->|"agent-requested secret: prompt"| OPR
  STORE -->|"protected handle, not submitted value"| AGT
  AGT -->|"sentinel on supported paths"| OUT["Outbound request"]
  OUT --> EG["Configured egress boundary"]
  STORE -->|"resolve"| EG
  EG -->|"credential substituted for its bound host"| API["Allowed destination"]
  EG -->|"unrecognized sentinel"| REF["Refused"]
```

Hermes supports environment- and vault-backed credentials, [context-local secret resolution for multiplexed profiles](https://github.com/NousResearch/hermes-agent/blob/6defe7eb6c462bb784d1f27f5afe7ca4b627fc70/agent/secret_scope.py), and an optional [iron-proxy integration](https://github.com/NousResearch/hermes-agent/blob/6defe7eb6c462bb784d1f27f5afe7ca4b627fc70/website/docs/user-guide/egress/iron-proxy.md) that supplies Docker tools with opaque provider tokens while a host-side proxy injects credentials. These are real protections with different custody and bypass limits; neither project's proxy is a substitute for process and network isolation. In OpenClaw, [`secrets audit`](/cli/secrets) finds plaintext at rest and `secrets configure --apply` moves supported fields behind refs. Workspace `.env` files cannot override provider keys or `OPENCLAW_*` runtime controls.

This is not a unique pattern. MCP supports [out-of-band URL elicitation for sensitive data](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#url-mode-elicitation-for-sensitive-data).

The store is a SQLite file with `0600` permissions, not an HSM. Use an external vault if you need stronger custody. A SecretRef does not stop an agent with host exec from reading files; use the sandbox for that.
