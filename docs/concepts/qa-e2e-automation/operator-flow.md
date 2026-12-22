---
doc-schema-version: 1
summary: "Start QA Lab, and run the observability, Matrix, Discord Mantis, and Slack desktop tests"
read_when:
  - You are running a QA lane end to end
  - You need the Matrix live lane or a Mantis runner
title: "Operator flow"
---

## Operator flow

QA Lab shows two panes: the Control UI with the agent, and the test chat with the scenario plan. Start it from a source checkout:

```bash
pnpm qa:lab:up
```

This builds the site, starts the Gateway in Docker, and prints the URL.

Choose what to run in the **Scenarios** panel. **Profile** runs a preset list, and checking scenarios replaces it. In **Config**, set the provider, models, channel, channel driver, evidence mode, and runtime pair. The **Run** panel shows what will run, and why anything is excluded.

Only one run can be active. A second one gets HTTP 409, and HTTP 503 while QA Lab shuts down.

To work on the QA Lab UI without rebuilding the image each time:

```bash
pnpm openclaw qa docker-build-image
pnpm qa:lab:build
pnpm qa:lab:up:fast
pnpm qa:lab:watch
```

The browser reloads when the UI changes.

### Observability smokes

Run these from a built source checkout when you change diagnostics. The npm package does not include QA Lab.

| Alias                                   | What it runs                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `pnpm qa:otel:smoke`                    | An agent turn that must export OpenTelemetry traces, metrics, and logs to a local receiver.      |
| `pnpm qa:otel:collector-smoke`          | The same, through a real OpenTelemetry Collector container. Use it for endpoint or OTLP changes. |
| `pnpm qa:prometheus:smoke`              | A check of the Prometheus metrics. Requests without authentication must be rejected.             |
| `pnpm qa:observability:smoke`           | `qa:otel:smoke`, then `qa:prometheus:smoke`.                                                     |
| `pnpm qa:observability:collector-smoke` | `qa:otel:collector-smoke`, then `qa:prometheus:smoke`.                                           |

These tests fail if exported data contains prompts, answers, secrets, or raw IDs. The OpenTelemetry tests write `otel-smoke-summary.json`.

### Matrix live lane

This runs the real Matrix plugin on a temporary Tuwunel server in Docker, so you need no Matrix account. With a mock model, you also need no provider key:

```bash
pnpm openclaw qa matrix --provider-mode mock-openai
```

With a live model:

```bash
OPENCLAW_LIVE_OPENAI_KEY="${OPENAI_API_KEY}" \
  pnpm openclaw qa matrix --provider-mode live-frontier
```

By default, this runs every Matrix scenario and continues after failures.

Common options:

| Flag                     | Default           | Purpose                                                                           |
| ------------------------ | ----------------- | --------------------------------------------------------------------------------- |
| `--scenario <id>`        | -                 | Select one scenario; repeatable.                                                  |
| `--fail-fast`            | off               | Stop after the first failed check or scenario.                                    |
| `--allow-failures`       | off               | Write artifacts without returning a failing exit code for scenario failures.      |
| `--provider-mode <mode>` | `live-frontier`   | Use `mock-openai` for repeatable dispatch or `live-frontier` for a live provider. |
| `--model <ref>`          | provider default  | Set the primary `provider/model` reference.                                       |
| `--alt-model <ref>`      | provider default  | Set the alternate model used by scenarios that switch models.                     |
| `--fast`                 | off               | Enable provider fast mode where supported.                                        |
| `--output-dir <path>`    | generated         | Choose the report directory; relative paths resolve against `--repo-root`.        |
| `--repo-root <path>`     | current directory | Run from a neutral working directory.                                             |
| `--sut-account <id>`     | `sut`             | Select the Matrix account id in the child gateway config.                         |

Matrix does not accept `--credential-source` or `--credential-role`. `--concurrency <count>` runs fewer scenarios at once.

| Variable                                | Default                                   | Meaning                                                                        |
| --------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| `OPENCLAW_QA_MATRIX_TUWUNEL_IMAGE`      | `ghcr.io/matrix-construct/tuwunel:v1.9.3` | Server image                                                                   |
| `OPENCLAW_QA_MATRIX_NO_REPLY_WINDOW_MS` | `8000`                                    | How long to wait before deciding that no reply came. Raise it on slow machines |

Each run writes `qa-suite-report.md`, `qa-suite-summary.json`, and `qa-evidence.json`. If cleanup fails, run the printed `docker compose ... down --remove-orphans` command.

### Discord Mantis scenarios

These reproduce specific bugs and do not run by default:

- `--scenario discord-status-reactions-tool-only` records the status reactions.
- `--scenario discord-thread-reply-filepath-attachment` checks that a thread reply keeps its `filePath` attachment.

To also record a video of the thread in Discord Web, set `MANTIS_DISCORD_VIEWER_CHROME_PROFILE_DIR` or `MANTIS_DISCORD_VIEWER_CHROME_PROFILE_TGZ_B64`. The video does not affect the result.

For the live tests on other channels, see the [channel QA reference](/concepts/qa-e2e-automation/channel-qa-reference#buzz-discord-slack-telegram-and-whatsapp-qa-reference).

### Mantis Slack desktop and visual-task runners

To run the Slack tests on a desktop VM that you can open with VNC:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --gateway-setup \
  --scenario slack-canary \
  --keep-lease
```

This opens Slack Web in the VM and saves `slack-qa/`, `slack-desktop-smoke.png`, and, when available, `slack-desktop-smoke.mp4`. `mantis-slack-desktop-smoke-report.md` shows how long each step took.

| Flag                         | Use                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--gateway-setup`            | Leaves a Slack Gateway running in the VM on port `38973`. Without it, the command runs the tests and exits |
| `--lease-id <cbx_...>`       | Reuses a VM, for example after you sign in to Slack Web through VNC                                        |
| `--hydrate-mode source`      | Installs and builds in the VM. This is the default                                                         |
| `--hydrate-mode prehydrated` | Skips that. The reused VM must already have `node_modules` and a built `dist/`                             |

To capture Slack approvals before and after a decision:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --approval-checkpoints \
  --credential-source convex \
  --credential-role maintainer
```

This cannot be combined with `--gateway-setup`, and accepts only approval scenarios. It saves `approval-checkpoints/<scenario>-pending.png` and `approval-checkpoints/<scenario>-resolved.png`, and fails if one is missing. To test Codex approvals, add `--scenario slack-codex-approval-exec-native` or `--scenario slack-codex-approval-plugin-native`.

For the checklist, GitHub workflow, and failure handling, see [Mantis Slack Desktop Runbook](/concepts/mantis-slack-desktop-runbook).

To let a model check what a browser shows:

```bash
pnpm openclaw qa mantis visual-task \
  --browser-url https://example.net \
  --expect-text "Example Domain" \
  --vision-model openai/gpt-5.6-luna
```

This records the browser and saves `visual-task.png`, `visual-task.mp4`, and `mantis-visual-task-report.md`. With `--expect-text`, it passes only if the model confirms that the text is visible. `--vision-mode metadata` checks the desktop and recording without a model. The task fails if there is no video. After a failure, the VM stays available through VNC.

### Credential pool health check

Before you use pooled credentials, run:

```bash
pnpm openclaw qa credentials doctor
```

This checks `OPENCLAW_QA_CONVEX_SITE_URL` and `OPENCLAW_QA_CONVEX_ENDPOINT_PREFIX`. It shows only whether `OPENCLAW_QA_CONVEX_SECRET_CI` and `OPENCLAW_QA_CONVEX_SECRET_MAINTAINER` are set. With the maintainer secret, it also checks that the pool can be reached.
