import { expect, it, vi } from "vitest";
import { useClientHarnesses } from "./client-harness.test-support.js";
import { withCodexAppServerClientRequestScope } from "./shared-client.js";

const createHarness = useClientHarnesses();

it.each([
  { setting: undefined, specific: undefined, explicit: undefined, expected: 60_000 },
  { setting: -1, specific: undefined, explicit: undefined, expected: 60_000 },
  { setting: 23, specific: undefined, explicit: undefined, expected: 23 },
  { setting: 83_000, specific: undefined, explicit: undefined, expected: 83_000 },
  { setting: 23, specific: 3_000, explicit: undefined, expected: 3_000 },
  { setting: 23, specific: 3_000, explicit: 13, expected: 13 },
])(
  "keeps the leased wire waiter alive until $expected ms ($setting/$specific/$explicit)",
  async ({ setting, specific, explicit, expected }) => {
    vi.useFakeTimers();
    const harness = createHarness();
    let outcome: string | undefined;
    const request = withCodexAppServerClientRequestScope({
      lease: { client: harness.client },
      options: {
        config: {
          ...(setting === undefined
            ? {}
            : { timeouts: { "plugin.codex.app-server.request": setting } }),
          ...(specific === undefined
            ? {}
            : {
                plugins: {
                  entries: { codex: { config: { appServer: { requestTimeoutMs: specific } } } },
                },
              }),
        },
        timeoutMs: explicit,
      },
      run: (client, options) => client.request("thread/list", {}, options()),
    }).catch((error: unknown) => {
      if (!(error instanceof Error)) {
        throw error;
      }
      outcome = error.message;
    });
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(harness.writes).toHaveLength(1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatch(/timed out/);
    await request;
  },
);
