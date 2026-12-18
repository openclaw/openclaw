---
title: "Skills config"
sidebarTitle: "Skills config"
summary: "Full reference for the skills.* config schema, install policy, agent allowlists, workshop settings, and sandbox env var handling."
read_when:
  - Configuring skill loading, install, or gating behavior
  - Setting per-agent skill visibility
  - Adjusting Skill Workshop learning mode or size limits
---

Most skills configuration lives under `skills` in
`~/.openclaw/openclaw.json`. Agent-specific visibility lives under
`agents.defaults.skills` and `agents.entries.*.skills`.

```json5
{
  skills: {
    allowBundled: ["gemini", "peekaboo"],
    load: {
      extraDirs: ["~/path/to/agent-scripts/skills"],
      allowSymlinkTargets: ["~/path/to/skills"],
      watch: true,
    },
    install: {
      preferBrew: true,
      nodeManager: "npm",
      allowUploadedArchives: false,
    },
    entries: {
      "image-lab": {
        enabled: true,
        apiKey: { source: "env", provider: "default", id: "GEMINI_API_KEY" },
        env: { GEMINI_API_KEY: "GEMINI_KEY_HERE" },
      },
      peekaboo: { enabled: true },
      sag: { enabled: false },
    },
  },
}
```

<Note>
  For built-in image generation, use `agents.defaults.mediaModels.image`
  plus the core `image_generate` tool instead of `skills.entries`. Skill
  entries are for custom or third-party skill workflows only.
</Note>

## Loading (`skills.load`)

| Key                               | Type       | Default | Description                                                                                                                                                                                 |
| --------------------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.load.extraDirs`           | `string[]` | —       | Extra skill directories, at the lowest precedence (below bundled and plugin skills). Supports `~`.                                                                                          |
| `skills.load.allowSymlinkTargets` | `string[]` | —       | Trusted real directories that symlinked skill folders may resolve into. Keep it narrow; do not list `~` or a whole projects directory. See [Symlinked skill roots](#symlinked-skill-roots). |
| `skills.load.watch`               | `boolean`  | `true`  | Discover skill changes from filesystem events, with a safety rescan every 30 minutes. See [Snapshots and refresh](/tools/skills#snapshots-and-refresh).                                     |

## Install (`skills.install`)

| Key                                    | Type                                 | Default | Description                                                                                                                          |
| -------------------------------------- | ------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `skills.install.preferBrew`            | `boolean`                            | `true`  | Prefer Homebrew installers when `brew` is available.                                                                                 |
| `skills.install.nodeManager`           | `"npm" \| "pnpm" \| "yarn" \| "bun"` | `"npm"` | Package manager for skill installs only. It does not change the OpenClaw runtime.                                                    |
| `skills.install.allowUploadedArchives` | `boolean`                            | `false` | Let trusted `operator.admin` Gateway clients install private zips staged through `skills.upload.*`. ClawHub installs do not need it. |

`openclaw setup --node-manager` and `openclaw onboard --node-manager` accept
`npm`, `pnpm`, or `bun`; set `"yarn"` directly in config. Setup keeps the
existing preference unless you pass `--node-manager`. Node is the recommended
OpenClaw runtime; Bun 1.4.4+ with WAL-reset-safe `node:sqlite` is an explicit
runtime opt-in.

## Operator Install Policy (`security.installPolicy`)

Use `security.installPolicy` when operators need a trusted local command to
approve or block skill and plugin installs with host-specific policy. The
policy runs after OpenClaw has staged source material and before the install
or update continues. It applies to ClawHub skills, uploaded skills, Git/local
skills, skill dependency installers, and plugin install/update sources.

```json5
{
  security: {
    installPolicy: {
      enabled: true,
      // Omit targets to cover every supported target.
      targets: ["skill", "plugin"],
      exec: {
        source: "exec",
        command: "/usr/local/bin/openclaw-install-policy",
        args: ["--json"],
        timeoutMs: 10000,
        noOutputTimeoutMs: 10000,
        maxOutputBytes: 1048576,
        passEnv: ["OPENCLAW_STATE_DIR", "PATH"],
        env: { POLICY_MODE: "strict" },
        trustedDirs: ["/usr/local/bin"],
      },
    },
  },
}
```

| Key                                             | Type                      | Default     | Description                                                                          |
| ----------------------------------------------- | ------------------------- | ----------- | ------------------------------------------------------------------------------------ |
| `security.installPolicy.enabled`                | `boolean`                 | `false`     | Enable the policy. Without a valid `exec` command, installs are blocked.             |
| `security.installPolicy.targets`                | `("skill" \| "plugin")[]` | all targets | Target filter. Omit it so new install targets do not fail open.                      |
| `security.installPolicy.exec.command`           | `string`                  | —           | Absolute path to the policy executable. Runs without a shell; the path is validated. |
| `security.installPolicy.exec.args`              | `string[]`                | —           | Static arguments passed after `command`.                                             |
| `security.installPolicy.exec.timeoutMs`         | `number`                  | `10000`     | Maximum runtime for one decision.                                                    |
| `security.installPolicy.exec.noOutputTimeoutMs` | `number`                  | `timeoutMs` | Maximum time without stdout or stderr before the install is blocked.                 |
| `security.installPolicy.exec.maxOutputBytes`    | `number`                  | `1048576`   | Maximum combined stdout and stderr bytes.                                            |
| `security.installPolicy.exec.env`               | `Record<string, string>`  | —           | Literal environment variables for the policy process.                                |
| `security.installPolicy.exec.passEnv`           | `string[]`                | —           | Variable names copied from the OpenClaw process. Only named variables pass.          |
| `security.installPolicy.exec.trustedDirs`       | `string[]`                | —           | Directories that may contain the policy executable.                                  |

The policy command and interpreter script arguments must be direct regular
files with trusted ownership, restricted permissions, and verifiable parent
directories. Symlinks and insecure paths are rejected.

The policy receives one JSON object on stdin with `protocolVersion: 1`,
`openclawVersion`, `targetType`, `targetName`, `sourcePath`, `sourcePathKind`,
optional structured `source`, structured `origin`, and `request`. It must
write one JSON object on stdout with an `allow`, `warn`, or `block` decision.
`warn` and `block` require a non-empty `reason`; every decision may include a
`findings` array. Each finding requires non-empty string `ruleId` and `message`
fields plus a `severity` of `info`, `warn`, or `critical`. Optional `file` and
`evidence` values must be non-empty strings; a finite numeric `line` is rounded
down and clamped to the safe-integer range from 1 through `Number.MAX_SAFE_INTEGER`.
Malformed finding entries are ignored, and
invalid optional fields are omitted. A non-array `findings` value is treated as
absent. Operator-facing reason and finding text are limited to 1,000 characters.
OpenClaw retains at most 100 normalized findings for display. Only a `warn`
response with more than 100 valid findings blocks installation and cannot be
acknowledged; `allow` and `block` retain the first 100. A warning stops the
install before commit. A `warn` review whose fully rendered notice, including
its title, target, sanitized reason and findings, and recovery guidance, exceeds
the 4,000-character aggregate display limit blocks installation without presenting a
partial review. An over-budget `block` remains terminal with a
bounded denial, while over-budget findings on `allow` are summarized in bounded
diagnostic output. Interactive CLI
plugin and skill commands ask the operator to type the target name using the
same `install anyway` or `update anyway` copy as suspicious ClawHub releases,
then run policy again before continuing. Declined and non-interactive commands
on the direct CLI may use `--acknowledge-install-policy-warning` as explicit
approval after review for every warning in that command invocation;
every approved warning is re-evaluated before continuing.
The Control UI can review and approve warnings for its plugin install request;
that approval covers every warning in the invocation, and each warning is
still re-evaluated. Other Gateway-backed and automatic installs remain blocked
when they have no operator-confirmation flow. Use an equivalent direct plugin
or skill command to review and approve the warning when one exists. Otherwise,
change `security.installPolicy` to return `allow` for the reviewed request,
then retry the managed flow. `--force` does not approve policy warnings. A `block`,
non-zero exit, timeout, invalid JSON, non-object response, missing or invalid
protocol version or decision, or missing or empty `warn`/`block` reason always
blocks installation.

OpenClaw does not execute install policy during normal Gateway startup.
Installs and updates are blocked when policy is enabled but unavailable.
`openclaw doctor` performs static validation; `openclaw doctor --deep`
executes a synthetic install check against the configured command.

Bulk updates apply policy per target: a blocked skill or plugin update fails
that target without disabling the policy or skipping later targets in the
batch.

Example stdin:

```json
{
  "protocolVersion": 1,
  "openclawVersion": "2026.6.1",
  "targetType": "skill",
  "targetName": "weather",
  "sourcePath": "/var/folders/.../openclaw-skill-clawhub/root",
  "sourcePathKind": "directory",
  "source": {
    "kind": "clawhub",
    "authority": "openclaw",
    "mutable": false,
    "network": true
  },
  "origin": {
    "type": "clawhub",
    "registry": "https://clawhub.openclaw.ai",
    "slug": "weather",
    "version": "1.0.0"
  },
  "request": {
    "kind": "skill-install",
    "mode": "install",
    "requestedSpecifier": "clawhub:weather@1.0.0"
  },
  "skill": {
    "installId": "clawhub"
  }
}
```

Minimal policy command:

```js
#!/usr/bin/env node

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  if (request.targetType === "plugin" && request.source?.kind === "local-path") {
    process.stdout.write(
      JSON.stringify({
        protocolVersion: 1,
        decision: "block",
        reason: "local plugin paths are not approved on this host",
      }),
    );
    return;
  }
  process.stdout.write(JSON.stringify({ protocolVersion: 1, decision: "allow" }));
});
```

## Bundled skill allowlist

`skills.allowBundled` (`string[]`) limits eligible **bundled** skills to the
listed names. An empty list disables all bundled skills. Managed, agent-level,
and workspace skills are unaffected.

## Per-skill entries (`skills.entries`)

Keys under `entries` match the skill `name` by default. If a skill defines
`metadata.openclaw.skillKey`, use that key instead. Quote hyphenated names
(JSON5 allows quoted keys).

```json5
{
  skills: {
    entries: {
      "image-lab": {
        enabled: true,
        apiKey: { source: "env", provider: "default", id: "GEMINI_API_KEY" },
        config: { endpoint: "https://example.invalid", model: "nano-pro" },
      },
    },
  },
}
```

| Key                            | Type                                 | Description                                                                                                                                                                           |
| ------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.entries.<key>.enabled` | `boolean`                            | `false` disables the skill even when bundled or installed. `coding-agent` is opt-in: set `true` and install and authenticate `claude`, `codex`, `opencode`, or another supported CLI. |
| `skills.entries.<key>.apiKey`  | `string \| { source, provider, id }` | For skills that declare `metadata.openclaw.primaryEnv`. Plaintext or a SecretRef such as `{ source: "env", provider: "default", id: "VAR_NAME" }`.                                    |
| `skills.entries.<key>.env`     | `Record<string, string>`             | Environment variables for the agent run. Injected only when not already set in the process.                                                                                           |
| `skills.entries.<key>.config`  | `object`                             | Custom per-skill configuration fields.                                                                                                                                                |

When a run starts, OpenClaw resolves the agent's eligible skills, applies `env`
and `apiKey` to `process.env` for the host run, and restores the original
environment when the run ends.

## Agent allowlists (`agents`)

Use agent config to give agents different visible skill sets from the same
skill roots. See [allowlist rules](/tools/skills#agent-allowlists).

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      skills: ["github", "weather"], // shared baseline
      systemAgent: { agentId: "writer" },
      authInheritance: { agentId: "writer" },
    },
    entries: {
      writer: { workspace: "~/.openclaw/workspace" }, // inherits github, weather
      docs: { skills: ["docs-search"] }, // replaces defaults entirely
      "locked-down": { skills: [] }, // no skills
    },
  },
  talk: { agentId: "writer" },
}
```

| Key                       | Type       | Description                                                                                 |
| ------------------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `agents.defaults.skills`  | `string[]` | Baseline for agents that omit `agents.entries.*.skills`. Omit to leave skills unrestricted. |
| `agents.entries.*.skills` | `string[]` | Final skill set for that agent. Replaces defaults, does not merge. `[]` exposes no skills.  |

<Warning>
  Agent skill allowlists filter skill discovery, prompts, slash commands,
  sandbox sync, and snapshots. They are not a shell authorization boundary. An
  agent with host `exec` can still run external clients or read host files,
  including MCP client registries such as
  `~/.openclaw/skills/config/mcporter.json`. For per-agent MCP isolation,
  combine allowlists with sandbox/OS-user isolation, deny or tightly allowlist
  host exec, and use per-agent credentials at the MCP server.
</Warning>

<a id="workshop-skills-workshop" />

## Workshop settings

Skill Workshop is a bundled plugin; its settings live under
`plugins.entries.skill-workshop.config`.

| Key                                                               | Type                           | Default  | Description                                                                                     |
| ----------------------------------------------------------------- | ------------------------------ | -------- | ----------------------------------------------------------------------------------------------- |
| `plugins.entries.skill-workshop.config.autonomous.mode`           | `"off" \| "propose" \| "auto"` | `"auto"` | Background learning mode. See below.                                                            |
| `plugins.entries.skill-workshop.config.autonomous.channelNotices` | `boolean`                      | `false`  | Post background review notices to channel conversations (except Slack) with an **Undo** button. |
| `plugins.entries.skill-workshop.config.maxSkillBytes`             | `number`                       | `40000`  | Maximum Workshop `SKILL.md` size in bytes (range 1024-200000).                                  |

- `auto`: agents save and update Workshop skills. A background review runs
  after substantial work, skills unused for 30 days are archived, and one
  oversized learned skill a day is [dieted](/tools/skill-workshop#skill-diet).
  Changes appear as a **Learned** row in the Control UI chat and can be undone.
- `propose`: the background review saves changes as
  [drafts](/tools/skill-workshop#drafts) to review with `/learn drafts`. No
  archiving or diet.
- `off`: no background review, unused-skill cleanup, or diet.
- User-prompted skill creation, `/learn`, and manual learning sessions work in
  every mode.

With `channelNotices: false`, notices appear only as the **Learned** row; the
Control UI shows channel notices as plain text. Saying "undo" works either way.
Skill descriptions are capped at 1024 bytes; keep them near 160 bytes.

`openclaw doctor --fix` (also run by `openclaw update`) moves legacy
`skills.workshop` settings here. It maps
`skills.workshop.autonomous.enabled: true` to `mode: "propose"` (`false` to
`"off"`) and deletes
`skills.workshop.approvalPolicy` and `skills.workshop.maxPending`.

See [Skill Workshop](/tools/skill-workshop) for the skill lifecycle, CLI, and
Gateway methods, and [Self-learning](/tools/self-learning) for eligibility,
privacy, cost, and troubleshooting.

## Symlinked skill roots

By default, workspace, project-agent, extra-dir, and bundled skill roots are
containment boundaries. A symlinked skill folder under `<workspace>/skills`
that resolves outside the root is skipped with a log message.

To allow an intentional symlink layout, declare the trusted target:

```json5
{
  skills: {
    load: {
      extraDirs: ["~/path/to/skills"],
      allowSymlinkTargets: ["~/path/to/skills"],
    },
  },
}
```

With this config, `<workspace>/skills/manager -> ~/path/to/skills`
is accepted after realpath resolution. `extraDirs` scans the sibling repo
directly; `allowSymlinkTargets` preserves the symlinked path for existing
layouts.

Skill Workshop uses each agent's `<state-dir>/agents/<agentId>/agent/workshop-skills`
containment boundary. It does not use `allowSymlinkTargets`, and it rejects
symlinked skills that resolve outside that directory.

Managed `~/.openclaw/skills` and personal `~/.agents/skills` directories
already accept skill-directory symlinks unconditionally (per-skill
`SKILL.md` containment still applies) — `allowSymlinkTargets` is only needed
for workspace, extra-dir, and project-agent (`<workspace>/.agents/skills`)
roots.

## Sandboxed skills and env vars

<Warning>
  `skills.entries.<skill>.env` and `apiKey` apply to **host** runs only.
  Inside a sandbox they have no effect — a skill that depends on
  `GEMINI_API_KEY` will fail with `apiKey not configured` unless the sandbox
  is given the variable separately.
</Warning>

Pass secrets into a Docker sandbox with:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        docker: {
          env: { GEMINI_API_KEY: "your-key-here" },
        },
      },
    },
  },
}
```

<Note>
  Users with Docker daemon access can inspect `sandbox.docker.env` values
  through Docker metadata. Use a mounted secret file, a custom image, or
  another delivery path when that exposure is not acceptable.
</Note>

## Related

<CardGroup cols={2}>
  <Card title="Skills reference" href="/tools/skills" icon="puzzle-piece">
    Loading order, authoring, gating, and SKILL.md format.
  </Card>
  <Card title="Skill Workshop" href="/tools/skill-workshop" icon="flask">
    Agent-learned skills, change history, and undo.
  </Card>
  <Card title="Self-learning" href="/tools/self-learning" icon="brain">
    Automatic, undoable skill learning from completed work.
  </Card>
  <Card title="Slash commands" href="/tools/slash-commands" icon="terminal">
    Native slash-command catalog and chat directives.
  </Card>
</CardGroup>
