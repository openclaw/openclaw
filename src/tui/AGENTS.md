# TUI Notes

[PTY lanes and watch mode](../../contributing/reference/test/lanes.md): fake `TuiBackend` proves the real `runTui()` loop only, not Gateway transport, embedded runtime, providers, persistence or live streaming.

Follow the [source-comment rule](../../AGENTS.md#design) in TUI code. Preserve rendered text and terminal output used as PTY test fixtures.
