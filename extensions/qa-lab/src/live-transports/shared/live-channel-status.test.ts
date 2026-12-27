import { expect, it, vi } from "vitest";
import { readLiveQaChannelAccounts } from "./live-channel-status.js";

it.each([
  { configured: undefined, caller: undefined, request: 5_000, probe: 2_000 },
  { configured: 0, caller: undefined, request: 5_000, probe: 2_000 },
  { configured: 700, caller: undefined, request: 700, probe: 700 },
  { configured: 9_000, caller: undefined, request: 9_000, probe: 9_000 },
  { configured: 9_000, caller: 100, request: 100, probe: 100 },
])(
  "bounds channel status by request, probe, and caller budgets: $request / $probe",
  async ({ configured, caller, request, probe }) => {
    const call = vi.fn().mockResolvedValue({});
    const cfg =
      configured === undefined
        ? undefined
        : {
            timeouts: {
              "plugin.qa-lab.channel-status.probe": configured,
              "plugin.qa-lab.channel-status.request": configured,
            },
          };
    await readLiveQaChannelAccounts({ cfg, call }, "example", { timeoutMs: caller });
    expect(call).toHaveBeenCalledWith(
      "channels.status",
      { probe: false, timeoutMs: probe },
      { timeoutMs: request },
    );
  },
);
