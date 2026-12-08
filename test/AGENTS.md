# Test Rules

- Follow the [source-comment rule](../AGENTS.md#runtime-and-code-safeguards) in test code. Preserve upstream fixture bytes, including the [official Beam client](fixtures/beam-live-handoff-client/README.md).
- Fake timers: call `vi.useFakeTimers()` directly in the test file; the unit-fast classifier routes on that call into `vitest.unit-fast-fake-timers`. Parallel `unit-fast` uses `isolate: false`; shared timer globals can hang real-timer tests.
