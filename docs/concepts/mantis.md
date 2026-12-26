---
summary: "Run live QA scenarios for OpenClaw and post screenshots and video on a pull request."
title: "Mantis"
read_when:
  - Building or running live visual QA for OpenClaw bugs
  - Adding before and after verification for a pull request
  - Adding Discord, Slack, WhatsApp, or other live transport scenarios
  - Running focused Control UI browser proof for a candidate ref
  - Debugging QA runs that need screenshots, browser automation, or VNC access
---

Mantis is a QA tool for OpenClaw contributors and maintainers. It runs a scenario,
captures screenshots and video, and posts them on a pull request.

Discord scenarios compare a known-bad version with a candidate. Slack and Control UI
scenarios check one candidate. WhatsApp and Matrix are not supported.

## Ownership

- `extensions/qa-lab/src/mantis/*`: scenarios, CLI, and evidence format.
- `extensions/qa-lab/src/live-transports/*`: test bots and report writers.
- `openclaw/crabbox`: Linux test machines with VNC.
- `.github/workflows/mantis-*.yml`: GitHub workflows.
- ClawSweeper: reviews the evidence. A Mantis result alone does not approve a PR.

## CLI commands

All commands are `pnpm openclaw qa mantis <command>`. Set
`OPENCLAW_BUILD_PRIVATE_QA=1` and `OPENCLAW_ENABLE_PRIVATE_QA_CLI=1` before you build,
and keep `OPENCLAW_ENABLE_PRIVATE_QA_CLI=1` set when you run them.

| Command                         | Purpose                                                                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discord-smoke`                 | Verify the Mantis Discord bot can see the guild/channel, post, and react.                                                                                 |
| `run`                           | Run a before/after scenario against baseline and candidate refs (Discord only).                                                                           |
| `desktop-browser-smoke`         | Lease/reuse a Crabbox desktop, open a visible browser, capture screenshot + video.                                                                        |
| `slack-desktop-smoke`           | Lease/reuse a Crabbox desktop, run Slack QA inside it, open Slack Web, capture evidence.                                                                  |
| `visual-task` / `visual-driver` | Generic Crabbox desktop capture with optional image-understanding assertions; `visual-driver` is the driver half launched under `crabbox record --while`. |

Every command accepts `--repo-root <path>` and `--output-dir <path>`; Crabbox
commands also accept `--crabbox-bin`, `--provider`, `--machine-class`/`--class`,
`--lease-id`, `--idle-timeout`, `--ttl`, and `--keep-lease`. Local CLI defaults
for provider/class are `hetzner`/`beast`, except `desktop-browser-smoke` defaults
to class `tiny`; CI workflows usually override both.

### `discord-smoke`

```bash
pnpm openclaw qa mantis discord-smoke \
  --output-dir .artifacts/qa-e2e/mantis/discord-smoke
```

Checks that the bot can see the guild and channel. Unless you add `--skip-post`, it also
posts a message and adds a `👀` reaction. Writes `mantis-discord-smoke-summary.json` and
`mantis-discord-smoke-report.md`.

Token resolution order: `--token-file` value, then `OPENCLAW_QA_DISCORD_MANTIS_BOT_TOKEN`
(override with `--token-env`), then a file named by `OPENCLAW_QA_DISCORD_MANTIS_BOT_TOKEN_FILE`
(override with `--token-file-env`). Guild/channel ids come from
`OPENCLAW_QA_DISCORD_GUILD_ID` / `OPENCLAW_QA_DISCORD_CHANNEL_ID` (override with
`--guild-id` / `--channel-id`) and must be 17-20 digit Discord snowflakes. Set
`OPENCLAW_QA_REDACT_PUBLIC_METADATA=1` to replace bot/guild/channel/message ids
and names with `<redacted>` in the published summary and report.

### `run`

```bash
pnpm openclaw qa mantis run \
  --transport discord \
  --scenario discord-status-reactions-tool-only \
  --baseline origin/main \
  --candidate HEAD \
  --output-dir .artifacts/qa-e2e/mantis/local-discord-status-reactions
```

`--transport` accepts only `discord`. `--scenario` is one of:

| Scenario                                   | Default baseline                           | Baseline expects                         | Candidate expects            |
| ------------------------------------------ | ------------------------------------------ | ---------------------------------------- | ---------------------------- |
| `discord-status-reactions-tool-only`       | `0bf06e953fdda290799fc9fb9244a8f67fdae593` | `queued-only`                            | `queued -> thinking -> done` |
| `discord-thread-reply-filepath-attachment` | `81349cdc2a9d5143fd0991ed858b739e7d96e05c` | thread reply omits `filePath` attachment | thread reply includes it     |

`--candidate` defaults to `HEAD`. Other flags: `--credential-source`
(default `convex`), `--credential-role` (default `ci`), `--provider-mode`
(default `live-frontier`), `--fast` (default on), `--skip-install`, `--skip-build`.

`--output-dir` must be a relative folder inside the repository. Use a different folder
for each command that runs at the same time. For each version, the runner makes a
checkout under `<output-dir>.worktrees/`, installs, builds, and runs the scenario. The
command exits nonzero unless the baseline fails and the candidate passes.

If a run fails, it writes `error.txt` and keeps the previous results.

### `desktop-browser-smoke`

```bash
pnpm openclaw qa mantis desktop-browser-smoke \
  --output-dir .artifacts/qa-e2e/mantis/desktop-browser
```

Opens `--browser-url` (default `https://openclaw.ai`) or `--html-file` in a browser on a
Crabbox desktop, and saves `desktop-browser-smoke.png`, `desktop-browser-smoke.mp4`, and
`remote-metadata.json` to `--output-dir`.

Flags:

- `--lease-id <cbx_...>` reuses a warmed desktop instead of creating one.
- `--browser-profile-dir <remote-path>` reuses a remote Chrome user-data-dir so a persistent desktop stays logged in between runs (used for a long-lived Discord Web viewer profile).
- `--browser-profile-archive-env <name>` restores a base64 `.tgz` Chrome profile archive from that env var before launch (default `OPENCLAW_MANTIS_BROWSER_PROFILE_TGZ_B64`); used for logged-in witnesses like Discord Web.
- `--video-duration <seconds>` controls MP4 capture length (default 10s).
- `--keep-lease` (or `OPENCLAW_MANTIS_KEEP_VM=1`) keeps a lease this run created open for VNC inspection; failed runs that created a lease also keep it by default.

For Discord Web screenshots, use a dedicated viewer account, not a bot token.
`OPENCLAW_QA_DISCORD_CAPTURE_UI_METADATA=1` also saves the Discord Web URL, and
`OPENCLAW_QA_DISCORD_KEEP_THREADS=1` keeps the thread open for the browser.

In GitHub, set `MANTIS_DISCORD_VIEWER_CHROME_PROFILE_DIR` to a signed-in profile, or
`MANTIS_DISCORD_VIEWER_CHROME_PROFILE_TGZ_B64` for a small one. Without either, the
workflow skips the Discord Web screenshot.

### `slack-desktop-smoke`

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --output-dir .artifacts/qa-e2e/mantis/slack-desktop \
  --gateway-setup \
  --scenario slack-canary \
  --keep-lease
```

Copies your checkout to a Crabbox desktop, runs Slack QA there, opens Slack Web, and
copies the results and recording back. See the
[Mantis Slack desktop runbook](/concepts/mantis-slack-desktop-runbook).

With `--gateway-setup`, the command starts a disposable OpenClaw Gateway in the VM on
port 38973 and leaves Chrome running. Without it, two test bots talk to each other.

Required env for `--credential-source env` (local default is `env`; role
default is `maintainer`):

- `OPENCLAW_QA_SLACK_CHANNEL_ID`
- `OPENCLAW_QA_SLACK_DRIVER_BOT_TOKEN`
- `OPENCLAW_QA_SLACK_SUT_BOT_TOKEN`
- `OPENCLAW_QA_SLACK_SUT_APP_TOKEN`
- `OPENCLAW_LIVE_OPENAI_KEY`, or `OPENAI_API_KEY`

With `--credential-source convex`, Mantis borrows Slack credentials from the shared
pool, so you need only the Convex broker secret.

| Flag or variable                                      | Meaning                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `--slack-url <url>`                                   | Page to open. Default: the test channel.                                                          |
| `--slack-channel-id <id>`                             | Channel that the Gateway accepts messages from.                                                   |
| `--approval-checkpoints`                              | Tests the Slack approval buttons instead of Gateway setup. Cannot be used with `--gateway-setup`. |
| `--hydrate-mode source\|prehydrated`                  | [Hydrate mode](/concepts/mantis-slack-desktop-runbook#hydrate-modes).                             |
| `--provider-mode`, `--model`, `--alt-model`, `--fast` | Passed to Slack QA.                                                                               |
| `OPENCLAW_MANTIS_SLACK_BROWSER_PROFILE_DIR`           | Chrome profile in the VM. Default: `$HOME/.config/openclaw-mantis/slack-chrome-profile`.          |

Approval screenshots are drawn from the Slack API message, not from Slack Web.
`slack-desktop-smoke.png` shows Slack Web only if the browser was already signed in.

## Evidence manifest

The publisher needs a version 2 `mantis-evidence.json` next to the report. Each version
must set `expectationMet`:

```json
{
  "schemaVersion": 2,
  "id": "discord-status-reactions",
  "title": "Mantis Discord Status Reactions QA",
  "summary": "Human-readable top summary for the PR comment.",
  "scenario": "discord-status-reactions-tool-only",
  "comparison": {
    "baseline": {
      "sha": "<baseline-sha>",
      "status": "fail",
      "expected": "queued-only",
      "expectationMet": true
    },
    "candidate": {
      "sha": "<candidate-sha>",
      "status": "pass",
      "expected": "queued -> thinking -> done",
      "expectationMet": true
    },
    "pass": true,
    "outcome": "pass"
  },
  "artifacts": [
    {
      "kind": "timeline",
      "lane": "baseline",
      "label": "Baseline queued-only",
      "path": "baseline/timeline.png",
      "targetPath": "baseline.png",
      "alt": "Baseline Discord timeline",
      "width": 420
    }
  ]
}
```

The manifest describes the evidence; it does not prove anything by itself. Look at the
screenshots and logs before you rely on a result. A setup failure or a missing
observation is inconclusive.

A local `qa mantis run` writes version 1, which the publisher rejects.

`path` is relative to the manifest. `targetPath` is relative to the upload folder. A
missing file is skipped only if its entry has `"required": false`.

Artifact kinds: `timeline` (generated before/after comparison screenshot),
`desktopScreenshot` (VNC/browser screenshot), `motionPreview` (inline animated
GIF from the recording), `motionClip` (motion-trimmed MP4), `fullVideo` (full
recording), `metadata` (JSON/log sidecar), `report` (Markdown report).

`qa mantis run` writes:

```text
.artifacts/qa-e2e/mantis/<run-id>/
  error.txt # failures only
  mantis-report.md
  mantis-evidence.json
  baseline/
  candidate/
  comparison.json
```

This command needs Linux or macOS. If cleanup fails, the checkout stays under
`<output-dir>.worktrees/`. Read `error.txt`, then remove the checkout with Git.

<Warning>
Screenshots can show private channel names, usernames, or messages. Set
`OPENCLAW_QA_REDACT_PUBLIC_METADATA=1` before you upload them publicly. The Discord and
Slack workflows set it by default.
</Warning>

## GitHub automation

`scripts/mantis/publish-pr-evidence.mjs` uploads the files to the Mantis R2 bucket and
creates or updates one PR comment. It needs:

- `MANTIS_ARTIFACT_R2_ACCESS_KEY_ID`
- `MANTIS_ARTIFACT_R2_SECRET_ACCESS_KEY`
- `MANTIS_ARTIFACT_R2_BUCKET` (workflows set `openclaw-crabbox-artifacts`)
- `MANTIS_ARTIFACT_R2_ENDPOINT`
- `MANTIS_ARTIFACT_R2_REGION` (workflows set `auto`)
- `MANTIS_ARTIFACT_R2_PUBLIC_BASE_URL` (workflows set `https://artifacts.openclaw.ai`)

Comments come from the Mantis GitHub App (`MANTIS_GITHUB_APP_ID` and
`MANTIS_GITHUB_APP_PRIVATE_KEY`). You start these workflows by hand:

| Workflow                          | What it does                                                                                                                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Mantis Discord Smoke`            | Runs `discord-smoke` on a ref.                                                                                                                                                                                   |
| `Mantis Discord Status Reactions` | Compares `baseline_ref` and `candidate_ref` with `discord-status-reactions-tool-only`. Refs must be on `origin/main`, a release tag (`v*`), or the head of an open PR.                                           |
| `Mantis Scenario`                 | Starts any scenario: `scenario_id` (`discord-status-reactions-tool-only`, `discord-thread-reply-filepath-attachment`, `slack-desktop-smoke`, `web-ui-chat-proof`), `baseline_ref`, `candidate_ref`, `pr_number`. |
| `Mantis Slack Desktop Smoke`      | Runs `slack-desktop-smoke --gateway-setup` on `aws` (default) or `hetzner`.                                                                                                                                      |
| `Mantis Web UI Chat Proof`        | Tests Control UI chat against a mocked Gateway. It does not test native apps.                                                                                                                                    |

<a id="selected-proof-inside-a-clawsweeper-review" />

### Ask for proof in a review

Maintainers can ask ClawSweeper to include proof in a pull request review:

```text
@clawsweeper proof
@clawsweeper proof web-ui-chat-proof
@clawsweeper proof telegram-bot-e2e-proof
@clawsweeper proof web-ui-chat-proof,telegram-bot-e2e-proof
```

Without a name, the reviewer picks the checks. ClawSweeper tests the current PR head.
This works only where the ClawSweeper proof integration is deployed.

- `web-ui-chat-proof` runs the fixed Control UI chat test against a mocked Gateway.
- `telegram-bot-e2e-proof` sends test messages and button clicks on Telegram's Test
  Server. It does not cover groups, media, or live Telegram.

The checks share at most 20 minutes. A missing or late result is inconclusive. A
successful run does not approve the PR; the reviewer still judges the result.

<a id="telegram-proof-is-a-separate-qa-entrypoint" />

### Telegram

Telegram has no `qa mantis` command. Use `pnpm openclaw qa telegram`, or the skill at
`.agents/skills/telegram-e2e-userbot/SKILL.md` to record a real test user. The skill
can also check edits, deletions, reactions, and typing.

<Warning>
The skill's doctor contacts Telegram and borrows a shared test account. Do not run it
without permission to use that account.
</Warning>

## Machines and secrets

Set the default machine with `OPENCLAW_MANTIS_CRABBOX_PROVIDER` and
`OPENCLAW_MANTIS_CRABBOX_CLASS`, or with `--provider` and `--class`. New AWS machines
for `slack-desktop-smoke --hydrate-mode source` get at least 16 GiB of memory.

The machine needs Linux with a desktop, Chrome or Chromium, VNC, a
[supported Node version](/install/node-compatibility), pnpm, and outbound network access.

Environment variables:

- `OPENCLAW_QA_DISCORD_MANTIS_BOT_TOKEN`
- `OPENCLAW_QA_DISCORD_GUILD_ID`
- `OPENCLAW_QA_DISCORD_CHANNEL_ID`
- Local `qa mantis run --credential-source env` also requires
  `OPENCLAW_QA_DISCORD_DRIVER_BOT_TOKEN`, `OPENCLAW_QA_DISCORD_SUT_BOT_TOKEN`,
  and `OPENCLAW_QA_DISCORD_SUT_APPLICATION_ID`. GitHub workflows normally use
  `--credential-source convex` with the variables below.
- `OPENCLAW_QA_REDACT_PUBLIC_METADATA=1` for public artifact uploads
- `OPENCLAW_QA_CONVEX_SITE_URL`, `OPENCLAW_QA_CONVEX_SECRET_CI`
- `OPENAI_API_KEY`
- `CRABBOX_COORDINATOR` / `CRABBOX_COORDINATOR_TOKEN` (workflows also accept
  `OPENCLAW_QA_MANTIS_CRABBOX_COORDINATOR` / `_TOKEN` as a fallback and map
  them onto the plain names before invoking Crabbox)
- `CRABBOX_ACCESS_CLIENT_ID`, `CRABBOX_ACCESS_CLIENT_SECRET`
- `MANTIS_GITHUB_APP_ID`, `MANTIS_GITHUB_APP_PRIVATE_KEY`

Never print tokens, cookies, or VNC passwords in output. If a token appears in an issue, PR, chat, or log, replace it.

## Run outcomes

- **Bug reproduced**: the baseline failed as expected.
- **Harness failure**: setup, credentials, the browser, or a provider failed, so the
  run says nothing about the bug.

## Adding a scenario

Add Discord comparisons to `MANTIS_SCENARIO_CONFIGS` in
`extensions/qa-lab/src/mantis/run.runtime.ts`. To test only one version in a browser,
add an E2E test and a workflow that writes the same evidence manifest.

Check a result through the platform's API where you can, such as reaction state or a
thread ID. Use screenshots only when the UI is the only thing to check.

<a id="open-questions" />

## Related

- [Mantis Slack desktop runbook](/concepts/mantis-slack-desktop-runbook)
- [QA overview](/concepts/qa-e2e-automation)
