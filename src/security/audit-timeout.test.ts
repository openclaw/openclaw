import { expect, it, vi } from "vitest";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runSecurityAuditCore } from "./audit.js";

vi.mock("../config/timeout-defaults.js", { spy: true });

it.each([
  [undefined, undefined, undefined, 5_000],
  [900, 3_000, undefined, 900],
  [14_000, 3_000, undefined, 14_000],
  [undefined, 3_000, undefined, 3_000],
  [0, 3_000, undefined, 3_000],
  [14_000, 3_000, 850, undefined],
] as const)(
  "selects the audit context timeout (config=%s, env=%s, caller=%s)",
  async (configured, envMs, caller, expected) => {
    const resolver = vi.mocked(resolveTimeoutMs);
    resolver.mockClear();
    const stop = new Error("stop before audit collection");
    await expect(
      runSecurityAuditCore({
        config: configured === undefined ? {} : { timeouts: { "security.audit.deep": configured } },
        sourceConfig: { timeouts: { "security.audit.deep": 50_000 } },
        env: { OPENCLAW_TIMEOUTS: JSON.stringify({ "security.audit.deep": envMs }) },
        deepTimeoutMs: caller,
        includeFilesystem: false,
        get configPath(): string {
          throw stop;
        },
      }),
    ).rejects.toBe(stop);
    if (expected === undefined) {
      expect(resolver).not.toHaveBeenCalled();
    } else {
      expect(resolver).toHaveReturnedWith(expected);
    }
  },
);
