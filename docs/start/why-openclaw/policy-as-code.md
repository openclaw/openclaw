---
summary: "Permission modes, tool policy, and exec approvals as code-enforced gates rather than prompt requests"
title: "Policy as code"
read_when:
  - You need to know which OpenClaw denials are structural rather than model-dependent
  - You are configuring permission modes, tool policy, or exec approvals
  - You need to understand how approvals are bound and when requests are denied
---

Claude Code, Codex, and Goose also gate approvals in code. OpenClaw brings the same to a multi-channel assistant: [permission modes](/gateway/permission-modes) shape which tools exist at all. For OpenClaw-managed tools, a `read-only` session omits `edit`, `write`, and `apply_patch`, and its exec tool resolves to a deny policy at the call boundary. Native harnesses can retain their own tool surface and apply native permission controls separately ([Codex runtime policy](/plugins/codex-harness/runtime-behavior)). `full` requires `operator.admin` ([operator scopes](/gateway/operator-scopes)).

Three controls govern separate decisions ([sandbox vs. tool policy vs. elevated](/gateway/sandbox-vs-tool-policy-vs-elevated)). The sandbox decides where tools run. Tool policy decides which tools exist; deny always wins. The [audit ledger](/gateway/audit) records blocked outcomes, without the matched rule; debug logs name the rule. `tools.elevated` is an exec-only escape hatch that cannot override a deny.

[Exec approvals](/tools/exec-approvals) bind an approved run to its exact command, cwd, environment hash, and content-hashed file operands, and deny on any drift after approval. Commands that OpenClaw cannot bind this way are refused. When no approval UI is reachable, the answer is deny by default, and strict cases (inline eval, heredocs) cannot be softened by any fallback setting.

```mermaid actions={true} placement="top-right"
flowchart LR
  MODE["Permission mode"] -->|"read-only: mutation tools absent"| REG["OpenClaw-managed tools"]
  REG --> TP["Tool policy: deny wins"]
  TP --> PLACE["Exec placement: gateway host, sandbox, or node"]
  PLACE -->|"approval required"| APR["Bind approved command, cwd, environment, file operands"]
  PLACE -->|"no approval required by policy"| RUN["Run"]
  APR -->|"valid approval and binding"| RUN
  APR -->|"drift or required binding unavailable"| DENY["Deny"]
  APR -->|"no approval UI"| FALLBACK["Configured fallback: deny by default; strict cases always deny"]
```

Tool policy filters by name, not side effects: allowing `exec` while denying `write` does not make shell commands read-only. Use the sandbox to restrict side effects.
