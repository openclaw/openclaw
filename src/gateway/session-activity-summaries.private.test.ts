import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as utilityCompletion from "../agents/utility-completion.js";
import {
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createSessionActivitySummaries,
  type SessionActivitySummaryService,
} from "./session-activity-summaries.js";
import {
  activityRecapResult,
  createActivityRecapSessionFixture,
  messages,
  preparedActivityRecapModel,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";
import type { defaultCompleteModel } from "./session-observer-model.js";
import * as observerModel from "./session-observer-model.js";

let testState: OpenClawTestState;
let service: SessionActivitySummaryService;
const cfg: OpenClawConfig = { agents: { defaults: { utilityModel: "test/utility" } } };
const complete = vi.fn<typeof defaultCompleteModel>();

beforeEach(async () => {
  testState = await createActivityRecapSessionFixture(cfg);
  complete.mockReset().mockResolvedValue(activityRecapResult("Completed the requested work."));
  vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth").mockResolvedValue(true);
  vi.spyOn(observerModel, "defaultPrepareModel").mockResolvedValue(preparedActivityRecapModel);
  vi.spyOn(observerModel, "defaultCompleteModel").mockImplementation(complete);
  service = createSessionActivitySummaries({
    scheduler: createTestGatewayScheduler(),
    getConfig: () => cfg,
    onChanged: vi.fn(),
  });
});

afterEach(async () => {
  await service.dispose();
  await testState.cleanup();
  vi.restoreAllMocks();
});

it("never summarizes a private session", async () => {
  await messages(3);
  await patchSessionEntryCore(scope, () => ({ privateSession: true }));
  const work = new AsyncWorkScope();
  const result = await work.track(() => service.ensure(target, loadSessionEntryReadOnly(scope)));
  await work.drain();
  expect(result).toEqual({ state: "unavailable" });
  expect(complete).not.toHaveBeenCalled();
  expect(loadSessionEntryReadOnly(scope)?.activitySummary).toBeUndefined();
});
