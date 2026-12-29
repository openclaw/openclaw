---
summary: "Use `scopes.<scopeName>` to hold specific agents or channels to stricter policy than the baseline"
read_when:
  - Some agents or channels need stricter policy than the top-level baseline
  - You want to know which sections accept an `agentIds` or `channelIds` selector
  - A scoped container posture rule reports unobservable evidence
title: "Scoped policy overlays"
sidebarTitle: "Scoped overlays"
---

Apply stricter rules to named agents or channels. Part of the [`openclaw policy`](/cli/policy) reference.

## Scoped overlays

Add a scope under `scopes.<scopeName>`. The name is only a label. Top-level rules still apply, and the
scope adds stricter ones.

| Selector     | Supported sections                                                             | Use when                                          |
| ------------ | ------------------------------------------------------------------------------ | ------------------------------------------------- |
| `agentIds`   | `tools`, `agents.workspace`, `sandbox`, `dataHandling.memory`, `execApprovals` | One or more runtime agents need stricter rules.   |
| `channelIds` | `ingress.channels`                                                             | One or more channels need stricter ingress rules. |

An agent that is not in `agents.entries.*` is checked against the inherited defaults.

```jsonc
{
  "tools": {
    "exec": {
      "allowHosts": ["sandbox", "node"],
    },
  },
  "sandbox": {
    "requireMode": ["all", "non-main"],
  },
  "scopes": {
    "release-workspace": {
      "agentIds": ["release-agent", "review-agent"],
      "agents": {
        "workspace": {
          "allowedAccess": ["none", "ro"],
        },
      },
    },
    "release-lockdown": {
      "agentIds": ["release-agent"],
      "tools": {
        "exec": {
          "allowHosts": ["sandbox"],
          "allowSecurity": ["deny", "allowlist"],
          "requireAsk": ["always"],
        },
        "denyTools": ["exec", "process", "write", "edit", "apply_patch"],
      },
      "sandbox": {
        "requireMode": ["all"],
        "allowBackends": ["docker"],
      },
      "dataHandling": {
        "memory": {
          "denySessionTranscriptIndexing": true,
        },
      },
    },
    "shell-sandbox": {
      "agentIds": ["shell-agent"],
      "sandbox": {
        "allowBackends": ["openshell"],
        "containers": {
          "requireReadOnlyMounts": false,
        },
      },
    },
    "telegram-ingress": {
      "channelIds": ["telegram"],
      "ingress": {
        "channels": {
          "allowDmPolicies": ["pairing"],
          "denyOpenGroups": true,
          "requireMentionInGroups": true,
        },
      },
    },
  },
}
```

- An agent can be in several scopes. If two scopes set the same field, the second must be equally strict or stricter.
- `sandbox.containers.*` works only for backends that report container settings, such as Docker and Podman. For others, policy reports `policy/sandbox-container-posture-unobservable`. Scope these rules to agents that use Docker or Podman.
- Name each backend: `allowBackends: ["docker"]` does not allow `podman`.
- `ingress.session.requireDmScope` is global. It cannot be set per channel.
- Every scope must be valid, or the policy file is rejected.
