---
name: control-ui-e2e
description: Control UI browser tests, visual reviews and recordings, interaction performance audits, and Run Inspector evidence.
---

# Control UI E2E

## Workflow

1. **Select proof.** Name a scenario and boundary per change. Use browser E2E for routing, boot, Gateway handshake, and full flows. Use browser/unit tests for isolated rendering. Read each applicable branch below. The [state capture gate](../openclaw-pr-maintainer/references/media.md#error-empty-and-loading-states) requires actual UI captures for every added or changed error, empty, or loading state, including copy. Use real channels for notices.
2. **Prepare fixtures.** Follow [testing policy](../openclaw-testing/SKILL.md). Preserve shared installs. Run the intended source or production build with synthetic Gateway data from `ui/src/test-helpers/control-ui-e2e.ts`. Extend typed scenarios until all responses are defined. Real Gateway/provider credentials require explicit live-proof authorization.
3. **Exercise behavior.** Install the mock before navigation. Use visible controls and assert both UI results and relevant Gateway requests. Retain failed assertions and resolve surprises at the product or fixture owner before replay.
4. **Deliver evidence.** Apply artifact and branch checks. Link evidence for each result and distinguish failures from untested states.

## UI Stress Test

For substantial layout/component changes or multi-state design feedback, read
[visual proof](references/visual-proof.md#ui-stress-test) before building the
stress-test gallery. Small copy/icon changes may use focused proof.

## Visual Proof Default

For appearance changes, screenshots, transient-state capture, or video, read
[visual proof](references/visual-proof.md). Appearance changes require inspected
before/after evidence; behavior assertions alone can suffice for nonvisual fixes.

## Interaction Performance Audits

For UI slowness, responsiveness audits, or automatic Chrome trace collection,
read [interaction profiling](references/interaction-performance.md) before
choosing the build, fixtures, and measurement boundaries.

## Run Inspector evidence

For run/execution/decision evidence, read
[Run Inspector capture](references/run-inspector.md) before selecting a receipt.

## Artifacts

- Allocate with `createControlUiE2eArtifactDir(scope, parentDir?)`, once per attempt
  or standalone invocation. Pass the directory to capture helpers; keep distinct
  stage filenames and the report, screenshots, traces, and video together.
- The helper owns parent selection. Preserve existing output controls, gates,
  viewport, and recording options; use its returned path in the final report.
- Retain failed and successful attempts. Clean up only exact owned directories
  after review; never clear shared artifact parents or overwrite earlier proof.
- Timeout diagnostics use fresh children of their existing diagnostic parent.
  Mantis retains every attempt. Real-Gateway, `chat-outbox-*`, and
  `chat-attachment-read-lifecycle` suites have separate owners: verify their
  retention behavior before claiming replay-safe capture.

## Running a focused test

Use the current scripts in `package.json` and
[testing policy](../openclaw-testing/SKILL.md). For a worktree's focused browser test:

```bash
node scripts/run-vitest.mjs run --config test/vitest/vitest.ui-e2e.config.ts --configLoader runner ui/src/e2e/chat-flow.messaging.e2e.test.ts
```
