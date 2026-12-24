---
summary: "`policy check`, `policy compare`, and the `plugins.entries.policy.config` settings that govern them"
read_when:
  - You want to run policy checks while authoring
  - You want to compare a policy file against an authored baseline
  - You need to change where the policy artifact lives or hash-lock it
title: "Run and configure policy checks"
sidebarTitle: "Run checks"
---

Run policy checks, compare policy files, and configure the plugin. Part of the [`openclaw policy`](/cli/policy) reference.

## Run checks

```bash
openclaw policy check
openclaw policy check --agent ops
openclaw policy check --json
openclaw policy check --severity-min error
```

`policy check` prints findings, evidence, and [hashes](/cli/policy/attestation). With multiple agents, pass
`--agent <id>` to select the workspace whose `policy.jsonc` and tools are checked.

`check`, `compare`, and `watch` print JSON with `--json` or when stdout is piped. `watch` prints one object
per line. A command failure prints `ok: false` with `error.type: "cli_error"` and exits with `2`.

### Compare with a baseline

```bash
openclaw policy compare --baseline official.policy.jsonc
openclaw policy compare --baseline official.policy.jsonc --agent ops
openclaw policy compare --baseline official.policy.jsonc --policy policy.jsonc --json
```

`policy compare` checks that your policy is at least as strict as a baseline, for example one from your
organization. It compares the two files only, not your settings.

| Rule type                              | Your policy must                                            |
| -------------------------------------- | ----------------------------------------------------------- |
| Allowlist                              | Allow the same or less.                                     |
| Denylist                               | Deny the same or more.                                      |
| Required boolean, exact list           | Match.                                                      |
| Ordered value, such as a security mode | Be the same or stricter.                                    |
| Routing probe                          | Keep the same route and agent. `matchedBy` can be narrower. |

You can add rules. A top-level rule can satisfy a scoped one. Scope names do not matter; the agents and
channels they select do.

```json
{
  "ok": true,
  "baselinePath": "official.policy.jsonc",
  "policyPath": "policy.jsonc",
  "rulesChecked": 3,
  "findings": []
}
```

## Configure policy

```jsonc
{
  "plugins": {
    "entries": {
      "policy": {
        "enabled": true,
        "config": {
          "enabled": true,
          "path": "policy.jsonc",
          "workspaceRepairs": false,
          "expectedHash": "sha256:...",
          "expectedAttestationHash": "sha256:...",
        },
      },
    },
  },
}
```

| Key under `plugins.entries.policy.config` | Purpose                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `enabled`                                 | Turn policy checks on or off. When on, a missing `policy.jsonc` is a finding.   |
| `path`                                    | Policy file location, relative to the workspace.                                |
| `workspaceRepairs`                        | Let `doctor --fix` [repair findings](/cli/policy/findings#repair).              |
| `expectedHash`                            | Report a finding when the policy file changes.                                  |
| `expectedAttestationHash`                 | Report a finding when the checked state changes from the last one you accepted. |
