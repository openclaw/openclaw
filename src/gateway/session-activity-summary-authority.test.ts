import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { ensureOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { recoveryFixture } from "./operator-run-recovery.test-support.js";
import { createActivitySummaryAuthority } from "./session-activity-summary-authority.js";
import { createSessionObserverCompletion } from "./session-observer-completion.js";
import { observerState } from "./session-observer-state.test-support.js";
import { modelMessage, preparedModel } from "./session-observer.test-utils.js";

it("stops writing summaries with a removed person's role", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { id } = ensureOpenClawIdUserProfile(
      { accountId: "acct", email: "person@id.example.test" },
      {},
    );
    const config: OpenClawConfig = {
      agents: { defaults: { model: "test/main", utilityModel: "test/utility" } },
      gateway: {
        ...gatewayWithRole("member", {
          agents: "*",
          scopes: ["operator.read", "operator.write"],
          sessions: { others: "none" },
        }),
        openclawId: { enabled: true },
      },
    };
    setRuntimeConfigSnapshot(config);
    const { context, target } = await recoveryFixture(stateDir, id, {
      config,
      scopes: ["operator.write"],
    });
    const createdActor = { type: "human", source: "profile", id } as const;
    const prepare = async (
      session?: Parameters<typeof createActivitySummaryAuthority>[0]["session"],
    ) => {
      const authority = createActivitySummaryAuthority({
        agentId: target.agentId,
        getEntry: () => ({ createdActor }),
        getConfig: () => config,
        assertCurrent: () => {},
        session,
      });
      try {
        const { refused, operatorAuthority } = await authority.prepare();
        return refused?.reason ?? operatorAuthority?.profileId;
      } finally {
        authority.release();
      }
    };
    const recap = () => prepare({ ...target, context });
    const completeModel = vi.fn(async () =>
      modelMessage({ headline: "Working", health: "on-track" }),
    );
    const observed = observerState({ utilityModelRef: "test/utility" });
    const observe = () =>
      createSessionObserverCompletion({
        getConfig: () => config,
        prepareModel: async () => preparedModel(),
        completeModel,
        isCurrent: () => true,
        readEntry: async () => ({ sessionId: target.sessionId, updatedAt: 0, createdActor }),
      })(observed, ["Edited the parser."]);
    try {
      await expect(recap()).rejects.toBeInstanceOf(GatewayOperatorAccessUnavailableError);
      setOpenClawIdMemberAccountLookup((account) => account === "acct");
      expect([await recap(), await prepare()]).toEqual([id, id]);
      await observe();
      expect(completeModel).toHaveBeenCalledOnce();

      setOpenClawIdMemberAccountLookup(() => false);
      expect.soft([await recap(), await prepare()]).toEqual(["session-access", "session-access"]);
      await expect.soft(observe()).rejects.toThrow("session-access");
      expect(completeModel).toHaveBeenCalledOnce();
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));
