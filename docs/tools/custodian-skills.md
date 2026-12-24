---
title: "Custodian skills"
sidebarTitle: "Custodian skills"
summary: "Release-versioned operational skills that only the configured Custodian agent can discover and use."
read_when:
  - Configuring or extending the Custodian agent
  - Reviewing agent-only skill loading
  - Planning operational skill coverage
---

Custodian skills are operational playbooks that ship with OpenClaw. Only the Custodian agent, set with
`agents.defaults.systemAgent.agentId`, can see and use them.

If you do not set it and have only one agent, that agent is the Custodian. If you have several agents
and no Custodian or older default agent, no agent gets these skills.

To turn off one skill, set `skills.entries.<name>.enabled: false`. Agent skill allowlists also apply.
See [Skills config](/tools/skills-config).

## Workflow contract

Each Custodian skill works in five steps:

1. **Gather**: read the config, with secrets removed, and check the live state.
2. **Mutate**: change settings with `openclaw config set` or `openclaw config patch`, or with Custodian
   tool actions. It never edits config files directly.
3. **Repair**: diagnose with `openclaw doctor --lint`. It runs
   `openclaw doctor --fix --non-interactive` only after you approve it.
4. **Prove**: test one real outcome.
5. **Report**: say what changed, what was observed, and what remains.

Secret values stay out of prompts, logs, and files. If a skill cannot prove the outcome, it reports what
blocks it instead of claiming success.

<Note>
`openclaw doctor --lint` exits with `1` when it has findings. Plain `openclaw doctor`, also with
`--non-interactive`, is not read-only: it can migrate config and state without `--fix`. See
[Doctor](/cli/doctor#lint-mode).
</Note>

<a id="first-wave" />
<a id="roadmap-catalog" />
<a id="tier-2-common-operations" />
<a id="tier-3-advanced-operations" />

## Included skills

| Skill                | Outcome                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `configure-channel`  | Configure and send a confirmed test message through a channel family such as Discord, Slack, Telegram, or WhatsApp. |
| `add-model-provider` | Configure API-key or subscription/OAuth provider access and run one live Gateway inference.                         |
| `diagnose-gateway`   | Perform read-only Gateway, config, SecretRef, channel-auth, log, and port triage.                                   |
| `cloud-image-bake`   | Bake a Cloud Worker image, prove it with a timed dispatch, and safely retire the superseded snapshot.               |

## Add an operator skill

Put your own skills in the Custodian agent's workspace, not in the package directory:

```text
<custodian-workspace>/skills/<skill-name>/SKILL.md
```

Use the same five steps and keep the description short. Start a new session after you change a skill. See
[SKILL.md format](/tools/skills#skillmd-format).

## Related

- [Skills](/tools/skills)
- [Skills config](/tools/skills-config)
- [Cloud Workers](/gateway/cloud-workers)
- [Gateway troubleshooting](/gateway/troubleshooting)
