# Test Rules

Follow the [source-comment rule](../AGENTS.md#design) in test code. Preserve upstream fixture bytes, including the [official Beam client](fixtures/beam-live-handoff-client/README.md).

Call `vi.useFakeTimers()` directly in test files so classification selects `vitest.unit-fast-fake-timers`. Parallel `unit-fast` shares globals (`isolate: false`).
