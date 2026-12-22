---
summary: "Policy evidence, the attestation hash tuple, and `policy watch` drift detection"
read_when:
  - You need a policy attestation hash for audit evidence
  - You want to accept a clean policy state and detect later drift
  - You are wiring policy into a CI or release gate
title: "Accept and watch policy state"
sidebarTitle: "Attestation"
---

Record a clean policy check, and detect later changes. Part of the [`openclaw policy`](/cli/policy) reference.

## Accept policy state

1. Review `policy.jsonc`.
2. Run `openclaw policy check --json`.
3. If it is clean, save `attestation.policy.hash` as `expectedHash` and `attestation.attestationHash` as `expectedAttestationHash` in the [plugin settings](/cli/policy/running-checks#configure-policy).
4. Run `openclaw doctor --lint` in CI or before a release.

After you change policy rules, update both hashes from a clean check. If only the workspace changes,
usually only `expectedAttestationHash` changes. An OpenClaw upgrade that adds evidence can also change it.

Shortened `--json` output:

```json
{
  "ok": true,
  "attestation": {
    "checkedAt": "2026-05-10T20:00:00.000Z",
    "policy": { "path": "policy.jsonc", "hash": "sha256:..." },
    "workspace": { "scope": "policy", "hash": "sha256:..." },
    "findingsHash": "sha256:...",
    "attestationHash": "sha256:..."
  },
  "evidence": {
    "channels": [
      {
        "id": "telegram",
        "provider": "telegram",
        "source": "oc://openclaw.config/channels/telegram",
        "enabled": false
      }
    ]
  },
  "checksRun": 30,
  "checksSkipped": 0,
  "findings": []
}
```

| Field             | Identifies                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `policy.hash`     | The policy file.                                                                              |
| `workspace.hash`  | The settings that were checked (`evidence`).                                                  |
| `findingsHash`    | The findings.                                                                                 |
| `attestationHash` | All of the above, and whether the check was clean. The same state always gives the same hash. |
| `checkedAt`       | When the check ran. Not part of any hash.                                                     |

`evidence` can also contain `mcpServers`, `modelProviders`, `modelRefs`, `network`, `gatewayExposure`,
`agentWorkspace`, `toolPosture`, `secrets`, `authProfiles`, and `tools`. It never contains secret values.

If another system uses policy to approve an action, have it record the `attestationHash` of the last clean
check.

## Watch for drift

```bash
openclaw policy watch --json
openclaw policy watch --agent ops --json
openclaw policy watch --once
```

`policy watch` repeats the check and reports when the result no longer matches `expectedAttestationHash`.

| Flag                 | Effect                                     |
| -------------------- | ------------------------------------------ |
| `--once`             | Check once and exit. Use this in CI.       |
| `--interval-ms <ms>` | Time between checks (default two seconds). |

It exits with `130` on `SIGINT`, `143` on `SIGTERM`, and `0` when the output pipe closes. See
[Exit codes](/cli/policy/findings#exit-codes) for the rest.
