---
summary: "Run Slack QA on a Linux desktop with Mantis, from GitHub or locally, and read the results."
read_when:
  - Running Mantis Slack desktop QA from GitHub or locally
  - Debugging slow Mantis Slack desktop runs
  - Choosing source, prehydrated, or warm-lease mode
  - Posting screenshot and video evidence to a PR
title: "Mantis Slack desktop runbook"
---

Use this [Mantis](/concepts/mantis) test for Slack bugs that need a real desktop,
Slack Web, and a running Gateway. It posts screenshots and video on the pull request.
Use it when unit tests or the ordinary Slack live test cannot show the bug.

## Terms

- **Crabbox**: the `openclaw/crabbox` service that supplies Linux machines with VNC.
- **Convex**: the service that lends Slack test credentials to a run.
- **Warm lease**: a machine kept from an earlier run. It can already have a signed-in
  browser and a prepared checkout.

## Storage model

Results go to `.artifacts/qa-e2e/mantis/...`. Use a different `--output-dir` for each
run at the same time; reusing one replaces the earlier results.

<Warning>
Never put secrets, browser cookies, Slack sign-ins, checkouts, `node_modules`, or `dist/`
into a machine image.
</Warning>

## GitHub dispatch

Run the workflow from `main`:

```bash
gh workflow run mantis-slack-desktop-smoke.yml \
  --ref main \
  -f candidate_ref=<trusted-ref-or-sha> \
  -f pr_number=<pr-number> \
  -f scenario_id=slack-canary \
  -f crabbox_provider=aws \
  -f keep_vm=false \
  -f hydrate_mode=source
```

`candidate_ref` must be on `main`, a release tag, or the head of an open PR in
`openclaw/openclaw`.

The workflow produces:

- uploaded artifact `mantis-slack-desktop-smoke-<run-id>-<attempt>`
- inline PR comment from the Mantis GitHub App
- `slack-desktop-smoke.png`, `slack-desktop-smoke.mp4`
- `slack-desktop-smoke-preview.gif`, `slack-desktop-smoke-change.mp4`
- `mantis-slack-desktop-smoke-summary.json`, `mantis-slack-desktop-smoke-report.md`
- remote logs: `slack-desktop-command.log`, `openclaw-gateway.log`, `chrome.log`, `ffmpeg.log`

## Local CLI

Run on a new machine:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --provider aws \
  --class standard \
  --gateway-setup \
  --credential-source convex \
  --credential-role maintainer \
  --provider-mode live-frontier \
  --model openai/gpt-5.4 \
  --alt-model openai/gpt-5.4 \
  --scenario slack-canary \
  --hydrate-mode source
```

Keep the machine so that you can open it with VNC:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --provider aws \
  --class standard \
  --gateway-setup \
  --scenario slack-canary \
  --keep-lease
```

Open VNC:

```bash
crabbox vnc --provider aws --id <cbx_id> --open
```

Reuse a warm lease:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --provider aws \
  --lease-id <cbx_id-or-slug> \
  --gateway-setup \
  --scenario slack-canary \
  --hydrate-mode source
```

Use `--hydrate-mode prehydrated` only when the reused remote workspace already
has `node_modules` and a built `dist/`. Mantis refuses to run otherwise.

Test the Slack approval buttons:

```bash
pnpm openclaw qa mantis slack-desktop-smoke \
  --provider aws \
  --class standard \
  --approval-checkpoints \
  --credential-source convex \
  --credential-role maintainer \
  --hydrate-mode source
```

You cannot use `--approval-checkpoints` with `--gateway-setup`. It runs
`slack-approval-exec-native` and `slack-approval-plugin-native` unless you name one with
`--scenario`, and saves `approval-checkpoints/<scenario>-pending.png` and
`approval-checkpoints/<scenario>-resolved.png`.

New machines are not signed in to Slack Web, so `slack-desktop-smoke.png` can show the
sign-in page. Use the approval images as evidence instead. To show Slack Web itself,
sign in on a kept machine.

## Hydrate modes

| Mode          | Use when                          | What it does                                                                      |
| ------------- | --------------------------------- | --------------------------------------------------------------------------------- |
| `source`      | Normal PR checks and new machines | Runs `pnpm install --frozen-lockfile --prefer-offline` and `pnpm build`. Slowest. |
| `prehydrated` | You prepared the kept machine     | Uses the existing `node_modules` and `dist/`. Fast.                               |

## Timing interpretation

`mantis-slack-desktop-smoke-report.md` includes phase timings:

| Phase                 | What it covers                               | If it is slow                                            |
| --------------------- | -------------------------------------------- | -------------------------------------------------------- |
| `crabbox.warmup`      | Starting the machine                         | Use a better Crabbox image.                              |
| `crabbox.inspect`     | Looking up the machine                       | -                                                        |
| `credentials.prepare` | Getting Slack credentials                    | -                                                        |
| `crabbox.remote_run`  | Install, build, Gateway start, and recording | Use a kept machine. In `prehydrated`, check it is ready. |
| `artifacts.copy`      | Copying results back                         | Check the video size.                                    |

`crabbox.remote_run` with status `accepted` means that the test passed even though the
remote command returned an error code.

## Evidence checklist

A good PR comment shows the scenario, the candidate SHA, pass or fail, links to the run
and its files, and a screenshot that shows the behavior.

Do not commit screenshots or videos to the repository.

## Failure handling

If the workflow fails before the machine starts, check the Actions job. The cause is
usually a `candidate_ref` that is not allowed, a missing secret, or a failed build.

If the run fails later, read:

```bash
cat mantis-slack-desktop-smoke-report.md
cat mantis-slack-desktop-smoke-summary.json
cat slack-desktop-command.log
cat openclaw-gateway.log
cat chrome.log
cat ffmpeg.log
```

If you kept the machine, open it with the `crabbox vnc ...` command in the report. Stop
it when you finish:

```bash
crabbox stop --provider aws <cbx_id-or-slug>
```

If the Slack sign-in expired, sign in again through VNC, then run with `--lease-id`.

## Related

- [QA overview](/concepts/qa-e2e-automation)
- [Slack channel](/channels/slack)
- [Testing](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing.md)
