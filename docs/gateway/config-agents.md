---
summary: "Agent defaults, multi-agent routing, session, messages, and talk config"
read_when:
  - Tuning agent defaults (models, thinking, workspace, media, skills)
  - Configuring multi-agent routing and bindings
  - Adjusting session, message delivery, and talk-mode behavior
title: "Configuration — agents"
---

Agent-scoped configuration keys under `agents.*`, `multiAgent.*`, `session.*`,
`messages.*`, and `talk.*`. For channels, tools, gateway runtime, and other
top-level keys, see [Configuration reference](/gateway/configuration-reference).

If you configure more than one agent, no agent is the default. Give each channel a binding, or name an `agentId` where a setting supports it. See [multi-agent routing](/gateway/config-agents/entries-and-multi-agent#multi-agent-routing).

Onboarding creates one agent with the id `main`. Use `--agent-name <name>` during setup to choose your own name.

If you add an agent called `main` after another agent already owns the install, you may see one of these errors. Run `openclaw doctor --fix` for both:

- `legacy-session-migration-required` — old `agent:main:*` sessions must be migrated first.
- `shared-auth-store-owned-by-main` — the shared credential store must be moved first.

<a id="where-each-section-moved" />

## What each page covers

- <a id="agent-defaults" /><a id="agents.defaults.workspace" /><a id="agents-defaults-workspace" /><a id="agents.defaults.cwd" /><a id="agents-defaults-cwd" /><a id="agents.defaults.reporoot" /><a id="agents-defaults-reporoot" /><a id="agents.defaults.skills" /><a id="agents-defaults-skills" /><a id="agents.defaults.skipbootstrap" /><a id="agents-defaults-skipbootstrap" /><a id="agents.defaults.skipoptionalbootstrapfiles" /><a id="agents-defaults-skipoptionalbootstrapfiles" /><a id="agents.defaults.contextinjection" /><a id="agents-defaults-contextinjection" /><a id="agents.defaults.bootstrapmaxchars" /><a id="agents-defaults-bootstrapmaxchars" /><a id="agents.defaults.bootstraptotalmaxchars" /><a id="agents-defaults-bootstraptotalmaxchars" /><a id="per-agent-bootstrap-profile-overrides" /><a id="bootstrap-truncation-notice" /><a id="context-budget-ownership-map" /><a id="agents.defaults.startupcontext" /><a id="agents-defaults-startupcontext" /><a id="agents.defaults.contextlimits" /><a id="agents-defaults-contextlimits" /><a id="agents.entries.*.contextlimits" /><a id="agents-entries-contextlimits" /><a id="skills.limits.maxskillspromptchars" /><a id="skills-limits-maxskillspromptchars" /><a id="agents.entries.*.skillslimits.maxskillspromptchars" /><a id="agents-entries-skillslimits-maxskillspromptchars" /><a id="agents.defaults.imagemaxdimensionpx" /><a id="agents-defaults-imagemaxdimensionpx" /><a id="agents.defaults.imagequality" /><a id="agents-defaults-imagequality" /><a id="agents.defaults.usertimezone" /><a id="agents-defaults-usertimezone" />[Configuration — agent workspace and bootstrap](/gateway/config-agents/workspace-and-bootstrap) — workspace, cwd, repo root, skills, bootstrap injection, context budgets, images, and timezone.
- <a id="agents.defaults.model" /><a id="agents-defaults-model" /><a id="agentsdefaultsmodelselectionscope" /><a id="agents.defaults.modelselectionscope" /><a id="agents-defaults-modelselectionscope" />[Configuration — agent models](/gateway/config-agents/models) — `agents.defaults.model`, fallback chains, per-purpose model slots, and model selection scope.
- <a id="runtime-policy" /><a id="cli-backend-selection" /><a id="openai-gpt-5-personality" />[Configuration — agent runtime and CLI backends](/gateway/config-agents/runtime-and-cli-backends) — runtime policy on providers and models, CLI backend selection, and GPT-5 personality.
- <a id="agents.defaults.heartbeat" /><a id="agents-defaults-heartbeat" /><a id="agents.defaults.systemagent" /><a id="agents-defaults-systemagent" /><a id="agents.defaults.compaction" /><a id="agents-defaults-compaction" /><a id="agents.defaults.contextpruning" /><a id="agents-defaults-contextpruning" /><a id="cache-ttl-mode-behavior" /><a id="agents.defaults.promptcachekeepwarm" /><a id="agents-defaults-promptcachekeepwarm" /><a id="block-streaming" /><a id="typing-indicators" />[Configuration — agent heartbeat, compaction, and streaming](/gateway/config-agents/heartbeat-compaction-and-streaming) — heartbeat migration, the system agent, compaction, context pruning, block streaming, and typing indicators.
- <a id="agentsdefaultssandbox" /><a id="agents.defaults.sandbox" /><a id="agents-defaults-sandbox" /><a id="sandbox-details" />[Configuration — agent sandboxing](/gateway/config-agents/sandbox) — the `agents.defaults.sandbox` block: image, workspace mode, mounts, and network policy.
- <a id="agentsentries-per-agent-overrides" /><a id="agents.entries-(per-agent-overrides)" /><a id="agents-entries-per-agent-overrides" /><a id="multi-agent-routing" /><a id="binding-match-fields" /><a id="per-agent-access-profiles" /><a id="full-access-no-sandbox" /><a id="read-only-tools-workspace" /><a id="no-filesystem-access-messaging-only" />[Configuration — per-agent entries and multi-agent routing](/gateway/config-agents/entries-and-multi-agent) — `agents.entries` overrides, `multiAgent` bindings, binding match fields, and access profiles.
- <a id="session" /><a id="session-field-details" />[Configuration — agent sessions](/gateway/config-agents/sessions) — `session.*` scope, identity links, reset policy, sharing, and retention.
- <a id="messages" /><a id="response-prefix" /><a id="ack-reaction" /><a id="queue" /><a id="inbound-debounce" /><a id="other-message-keys" /><a id="tts-(text-to-speech)" /><a id="tts-text-to-speech" /><a id="talk" />[Configuration — messages and talk](/gateway/config-agents/messages-and-talk) — `messages.*` delivery, prefixes, ack reactions, queueing, TTS, and `talk.*` defaults.

## Related

- [Configuration reference](/gateway/configuration-reference) — all other config keys
- [Configuration](/gateway/configuration) — common tasks and quick setup
- [Configuration examples](/gateway/configuration-examples)
- [Model providers](/concepts/model-providers) — provider setup and model catalogs
- [Agent bindings](/concepts/agent-bindings) — how channel accounts and users select an agent
- [Configuration — channels](/gateway/config-channels) — the matching `channels.*` reference
