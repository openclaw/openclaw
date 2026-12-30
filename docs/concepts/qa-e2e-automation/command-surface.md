---
doc-schema-version: 1
summary: "All `pnpm openclaw qa` commands, comparing builds, and running a QA profile"
read_when:
  - You need to pick the right qa subcommand
  - You are choosing a QA profile for `qa run`
title: "Command surface"
---

## Command surface

Run `pnpm openclaw qa <subcommand>` from a source checkout. Many commands also have a `pnpm qa:*` alias. A failed command prints the reason and exits with code 1.

| Command                                             | Purpose                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `qa run`                                            | Quick self-check. With `--qa-profile smoke-ci`, `release`, or `all`, runs [that profile](#profile-backed-qa-run).                                                              |
| `qa suite`                                          | Runs scenarios on the QA Gateway. `--token-efficiency` compares two runtimes. `--runner multipass` uses a temporary Linux VM.                                                  |
| `qa coverage`                                       | Lists scenario coverage. `--match <query>` finds scenarios for a behavior, `--tools` shows tool coverage, and `--json` prints JSON.                                            |
| `qa parity-report`                                  | Compares two `qa-suite-summary.json` files. `--runtime-axis --token-efficiency` compares Codex and OpenClaw.                                                                   |
| `qa differential --candidate <tarball>`             | Compares update, onboarding, and Doctor with the last release.                                                                                                                 |
| `qa confidence-report`                              | Checks QA evidence against a manifest and leaves nothing unclassified.                                                                                                         |
| `qa confidence-self-test`                           | Proves that the confidence check finds problems.                                                                                                                               |
| `qa jsonl-replay`                                   | Lists saved transcripts and their user turns. It runs no agent and always exits with status `1`.                                                                               |
| `qa knowledge-eval`                                 | Compares corrections and answers on two builds.                                                                                                                                |
| `qa character-eval`                                 | Runs the character scenario on several live models, with a judged report. See [Reporting](/concepts/qa-e2e-automation/qa-reporting#reporting).                                 |
| `qa manual`                                         | Runs one prompt on the chosen provider and model.                                                                                                                              |
| `qa ui`                                             | Starts the debugger UI (alias: `pnpm qa:lab:ui`).                                                                                                                              |
| `qa docker-build-image`                             | Builds the QA Docker image.                                                                                                                                                    |
| `qa docker-scaffold`                                | Writes a starter docker-compose file.                                                                                                                                          |
| `qa up`                                             | Builds and starts QA Lab in Docker and prints its URL (alias: `pnpm qa:lab:up`; `:fast` adds `--use-prebuilt-image --bind-ui-dist --skip-ui-build`).                           |
| `qa aimock`                                         | Starts only the AIMock provider server.                                                                                                                                        |
| `qa mock-openai`                                    | Starts only the `mock-openai` provider server.                                                                                                                                 |
| `qa credentials doctor` / `add` / `list` / `remove` | Manages the shared Convex credential pool.                                                                                                                                     |
| `qa buzz`                                           | Tests a real Buzz room.                                                                                                                                                        |
| `qa discord`                                        | Tests a real private Discord channel.                                                                                                                                          |
| `qa matrix`                                         | Tests Matrix on a temporary Tuwunel server. See [Matrix live lane](/concepts/qa-e2e-automation/operator-flow#matrix-live-lane).                                                |
| `qa slack`                                          | Tests a real private Slack channel.                                                                                                                                            |
| `qa telegram`                                       | Tests a real private Telegram group.                                                                                                                                           |
| `qa whatsapp`                                       | Tests real WhatsApp Web accounts.                                                                                                                                              |
| `qa mantis`                                         | Checks a live channel bug before and after a fix, with screenshots. See [Mantis](/concepts/mantis) and [Mantis Slack Desktop Runbook](/concepts/mantis-slack-desktop-runbook). |

### Compare a candidate with the last release

On a disposable test machine with Docker, run:

```bash
pnpm openclaw qa differential --candidate ./openclaw-candidate.tgz
```

This runs update, onboarding, and Doctor with each package from a clean state. It compares against the npm `latest` release.

| Flag                         | Use                                                                |
| ---------------------------- | ------------------------------------------------------------------ |
| `--baseline <version>`       | Compare with another version, or a file such as `./known-good.tgz` |
| `--driver-version <version>` | Start the update from another version                              |
| `--lane <name>`              | Run only `update`, `onboard`, or `doctor`                          |

Read `differential.json` in the printed folder. It lists changed exit codes, changed values, new errors, and steps that take at least twice as long. Any change fails the check, even an intended one, so compare it with the release notes. If the reference build also fails, the result proves nothing. A bug that both builds have is not reported.

### Compare Knowledge corrections across builds

Build each checkout with `pnpm build:runtime`. Set `OPENAI_API_KEY`, then run this from the checkout with QA Lab:

```sh
OPENCLAW_ENABLE_PRIVATE_QA_CLI=1 OPENCLAW_BUILD_PRIVATE_QA=1 pnpm openclaw qa knowledge-eval \
  --baseline ../main --candidate ../change
```

Each build runs 90 trials. The agent is corrected in one chat, then asked in a new chat. To measure normal variation, use the same checkout twice. The endpoint (or `OPENAI_BASE_URL`) must have `gpt-4o-mini-2024-07-18` and `gpt-4.1-2025-04-14`.

`summary.json` counts wrong answers, old answers, trials with saved claims, and citations that the correction does not support. If a grade looks wrong, read the file for that trial. The questions come from the [Letta Memory Leaderboard](https://github.com/letta-ai/letta-leaderboard/tree/802a794263279839f9384bfd518ca9da3d059d37/leaderboard).

### Profile-backed `qa run`

A profile is a list of scenarios from `taxonomy.yaml`:

| Profile    | Use                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `smoke-ci` | Repeatable checks with mock models and local channel servers                                                       |
| `release`  | Stable and LTS checks on live channels                                                                             |
| `all`      | Every category. You can also start it from the `QA Profile Evidence` GitHub Actions workflow with `qa_profile=all` |

`--surface` and `--category` narrow the profile. A scenario that lists several channels runs on each one the driver supports, and all must pass. `qa-evidence.json` lists results and missing coverage. `smoke-ci` writes a short version; use `--evidence-mode full` for all details:

```bash
pnpm openclaw qa run \
  --qa-profile smoke-ci \
  --category channels.conversation-routing-and-delivery \
  --provider-mode mock-openai \
  --output-dir .artifacts/qa-e2e/smoke-ci-profile-dispatch
```

To also use an OpenClaw profile, put it before `qa`:

```bash
pnpm openclaw --profile work qa run --qa-profile smoke-ci
```
