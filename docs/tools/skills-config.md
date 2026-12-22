---
title: "Skills config"
sidebarTitle: "Skills config"
summary: "Full reference for the skills.* config schema, install policy, agent allowlists, workshop settings, and sandbox env var handling."
read_when:
  - Configuring skill loading, install, or gating behavior
  - Setting per-agent skill visibility
  - Adjusting Skill Workshop learning mode or size limits
---

Most skill settings are under `skills` in `~/.openclaw/openclaw.json`. To choose which skills each
agent sees, use `agents.defaults.skills` and `agents.entries.*.skills`.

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
  For built-in image generation, use `agents.defaults.mediaModels.image`, not
  `skills.entries`.
</Note>

## Loading (`skills.load`)

| Key                               | Type       | Default | Description                                                                                                                                                                                 |
| --------------------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.load.extraDirs`           | `string[]` | —       | Extra skill directories, at the lowest precedence (below bundled and plugin skills). Supports `~`.                                                                                          |
| `skills.load.allowSymlinkTargets` | `string[]` | —       | Trusted real directories that symlinked skill folders may resolve into. Keep it narrow; do not list `~` or a whole projects directory. See [Symlinked skill roots](#symlinked-skill-roots). |
| `skills.load.watch`               | `boolean`  | `true`  | Pick up skill file changes automatically. See [Snapshots and refresh](/tools/skills#snapshots-and-refresh).                                                                                 |

## Install (`skills.install`)

| Key                                    | Type                                 | Default | Description                                                                                                                          |
| -------------------------------------- | ------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `skills.install.preferBrew`            | `boolean`                            | `true`  | Prefer Homebrew installers when `brew` is available.                                                                                 |
| `skills.install.nodeManager`           | `"npm" \| "pnpm" \| "yarn" \| "bun"` | `"npm"` | Package manager for skill installs only. It does not change the OpenClaw runtime.                                                    |
| `skills.install.allowUploadedArchives` | `boolean`                            | `false` | Let trusted `operator.admin` Gateway clients install private zips staged through `skills.upload.*`. ClawHub installs do not need it. |

`openclaw setup --node-manager` and `openclaw onboard --node-manager` accept `npm`, `pnpm`, or `bun`.
For `"yarn"`, edit the config.

## Operator Install Policy (`security.installPolicy`)

Set `security.installPolicy` to run your own command that approves or blocks installs and updates. It
covers ClawHub, uploaded, Git, and local skills, skill dependency installers, and plugins.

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

The policy command, and any script in its arguments, must be a regular file with trusted ownership and
restricted permissions. Symlinks are rejected.

OpenClaw sends one JSON object on stdin. The command must write one JSON object on stdout:

| Field             | Required               | Value                                                                                                                                   |
| ----------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `protocolVersion` | yes                    | `1`                                                                                                                                     |
| `decision`        | yes                    | `allow`, `warn`, or `block`                                                                                                             |
| `reason`          | for `warn` and `block` | Text shown to the operator, up to 1,000 characters                                                                                      |
| `findings`        | no                     | Array of objects with `ruleId`, `message`, and `severity` (`info`, `warn`, or `critical`), plus optional `file`, `line`, and `evidence` |

A missing command, non-zero exit, timeout, or invalid response blocks the install. So does a `warn` response with more
than 100 findings or more than 4,000 characters of rendered text.

A `warn` decision stops the install until an operator accepts it:

- **CLI:** type the target name when prompted. For non-interactive use, pass
  `--acknowledge-install-policy-warning` after you review the warning.
- **Control UI:** approve the warning during a plugin install.

This accepts every warning in that install, and the policy runs again before the install continues. Other
Gateway and automatic installs stay blocked on a warning. Use the CLI for them, or make the policy return
`allow`. `--force` does not accept warnings, and nothing overrides a `block`.

In a bulk update, a blocked target fails and the others continue. The policy does not run at Gateway
startup. To check your setup, run `openclaw doctor`. `openclaw doctor --deep` also runs the command with a
test request.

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

Use the skill's `name` as the key, or its `metadata.openclaw.skillKey` if it has one. Quote names with
hyphens.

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

## Agent allowlists (`agents`)

Give each agent its own set of skills. See [allowlist rules](/tools/skills#agent-allowlists).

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
  An allowlist hides skills from an agent. It does not limit what the agent can do in a shell. An agent
  with host `exec` can still run other programs and read host files, including
  `~/.openclaw/skills/config/mcporter.json`. To isolate agents, use sandboxing or separate OS users,
  restrict host exec, and use per-agent credentials.
</Warning>

<a id="workshop-skills-workshop" />

## Workshop settings

These settings are under `plugins.entries.skill-workshop.config`.

| Key                                                               | Type                           | Default  | Description                                                                                     |
| ----------------------------------------------------------------- | ------------------------------ | -------- | ----------------------------------------------------------------------------------------------- |
| `plugins.entries.skill-workshop.config.autonomous.mode`           | `"off" \| "propose" \| "auto"` | `"auto"` | Background learning mode. See below.                                                            |
| `plugins.entries.skill-workshop.config.autonomous.channelNotices` | `boolean`                      | `false`  | Post background review notices to channel conversations (except Slack) with an **Undo** button. |
| `plugins.entries.skill-workshop.config.maxSkillBytes`             | `number`                       | `40000`  | Maximum Workshop `SKILL.md` size in bytes (range 1024-200000).                                  |

| Mode      | Background review                            | Unused-skill cleanup and [skill diet](/tools/skill-workshop#skill-diet) |
| --------- | -------------------------------------------- | ----------------------------------------------------------------------- |
| `auto`    | Applies changes                              | On                                                                      |
| `propose` | Saves [drafts](/tools/skill-workshop#drafts) | Off                                                                     |
| `off`     | Off                                          | Off                                                                     |

You can still ask the agent to create skills in every mode.

If your config has old `skills.workshop` settings, run `openclaw doctor --fix` to move them here. See
[Skill Workshop](/tools/skill-workshop) and [Self-learning](/tools/self-learning).

## Symlinked skill roots

OpenClaw skips a symlinked skill folder in a workspace, project-agent, or extra directory if it points
outside that directory. To allow it, list the target:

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

This accepts `<workspace>/skills/manager -> ~/path/to/skills`. `extraDirs` also loads the target directory
directly.

`~/.openclaw/skills` and `~/.agents/skills` accept symlinked skill folders without this setting. Workshop
skills never do.

## Sandboxed skills and env vars

<Warning>
  `skills.entries.<skill>.env` and `apiKey` apply to **host** runs only. In a sandbox, a skill that
  needs `GEMINI_API_KEY` fails with `apiKey not configured` unless you give the sandbox the variable.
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
  Anyone with Docker daemon access can read `sandbox.docker.env` values. If that is not acceptable, use a
  mounted secret file or a custom image.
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
