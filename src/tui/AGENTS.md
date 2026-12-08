# TUI Notes

- Follow the [source-comment rule](../../AGENTS.md#runtime-and-code-safeguards) in TUI code. Preserve rendered text and terminal output used as PTY test fixtures.
- PTY lanes and watch mode: [test lanes](../../docs/reference/test/lanes.md). The fake-backend lane runs the real `runTui()` loop with a fake `TuiBackend`.
- Do not claim the fake-backend PTY harness proves Gateway transport, embedded backend runtime, providers, session persistence, or live streaming.
