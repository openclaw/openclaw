# Test Rules

Call `vi.useFakeTimers()` directly in test files so classification selects `vitest.unit-fast-fake-timers`. Parallel `unit-fast` shares globals (`isolate: false`).
