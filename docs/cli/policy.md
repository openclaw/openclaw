---
summary: "CLI reference for `openclaw policy` conformance checks"
read_when:
  - You want to check OpenClaw settings against an authored policy.jsonc
  - You want policy findings in doctor lint
  - You need a policy attestation hash for audit evidence
title: "Policy"
---

# `openclaw policy`

Check your OpenClaw settings against rules you write in `policy.jsonc`. Use it when you need to prove
statements such as "Telegram must not be enabled", detect drift, or record a hash for an audit.

Policy only reports. It does not block tool calls or change how agents run, and it does not check agents'
stored credentials. The bundled Policy plugin provides it:

```bash
openclaw plugins enable policy
openclaw policy check
```

The same findings appear in `openclaw doctor --lint`.

## Detailed topics

- <a id="quick-start" />[Author a policy file](/cli/policy/authoring): write `policy.jsonc`, with an example of every section.
- <a id="policy-rule-reference" /><a id="channels" /><a id="mcp-servers" /><a id="model-providers" /><a id="network" /><a id="message-routing" /><a id="ingress-and-channel-access" /><a id="gateway" /><a id="agent-workspace" /><a id="sandbox-posture" /><a id="data-handling" /><a id="secrets" /><a id="exec-approvals" /><a id="auth-profiles" /><a id="tool-metadata" /><a id="tool-posture" />[Policy rule reference](/cli/policy/rules): every rule and what it checks.
- <a id="scoped-overlays" />[Scoped overlays](/cli/policy/scopes): stricter rules for named agents or channels.
- <a id="run-checks" /><a id="configure-policy" />[Run checks](/cli/policy/running-checks): `policy check`, `policy compare`, and plugin settings.
- <a id="accept-policy-state" />[Accept policy state](/cli/policy/attestation): audit hashes and drift detection.
- <a id="findings" /><a id="repair" /><a id="exit-codes" />[Findings and repair](/cli/policy/findings): every check ID, automatic repairs, and exit codes.

## Related

- [Doctor lint mode](/cli/doctor#lint-mode)
- [Path CLI](/cli/path)
- [Policy plugin reference](/plugins/reference/policy) — the plugin that adds these policy-backed doctor checks
