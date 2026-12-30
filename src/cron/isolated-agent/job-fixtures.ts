import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../scheduled-occurrence.test-support.js";
type LooseRecord = Record<string, unknown>;

export function makeIsolatedAgentJobFixture(overrides?: LooseRecord) {
  return {
    id: "test-job",
    name: "Test Job",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "test" },
    ...overrides,
  } as never;
}

export function makeIsolatedAgentParamsFixture(overrides?: LooseRecord) {
  const jobOverrides =
    overrides && "job" in overrides ? (overrides.job as LooseRecord | undefined) : undefined;
  const cfg: OpenClawConfig = {};
  const params = {
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    deliveryAttemptFence: null,
    cfg,
    deps: {} as never,
    job: makeIsolatedAgentJobFixture(jobOverrides),
    message: "test",
    sessionKey: "cron:test",
    ...overrides,
  };
  if (params.cfg.session?.store === undefined) {
    params.cfg = {
      ...params.cfg,
      session: { ...params.cfg.session, store: "/tmp/store.json" },
    };
  }
  setRuntimeConfigSnapshot(params.cfg);
  return params;
}
