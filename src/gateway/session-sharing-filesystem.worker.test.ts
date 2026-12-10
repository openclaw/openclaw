import { expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { SessionActivitySummaryService } from "./session-activity-summaries.js";
import {
  createActivityRecapSessionFixture,
  recapRpc,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";
import { rolePolicyConfig, sharingPolicyClient } from "./session-sharing.test-utils.js";

function request(cfg: OpenClawConfig, client: GatewayClient | null = null) {
  const ensure = vi.fn<SessionActivitySummaryService["ensure"]>(async () => ({
    state: "unavailable",
  }));
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    sessionActivitySummaries: {
      ensure,
      beginCompletion: async () => undefined,
    },
  });
  return { ...recapRpc("sessions.activitySummary.ensure", context, "recap", client), ensure };
}

it("prepares activity-summary sharing facts without synchronous request-thread filesystem work", async () => {
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
  const state = await createActivityRecapSessionFixture(cfg);
  try {
    const rpc = request(cfg);
    await rpc.invoke({ sessions: [target, { key: "agent:main:missing", agentId: "main" }] });
    expect(rpc.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(rpc.ensure).not.toHaveBeenCalled();
    rpc.respond.mockClear();
    const stackTraceLimit = Error.stackTraceLimit;
    // Include the shared recorder's extra capture frame.
    Error.stackTraceLimit = 51;
    const observation = observeMainThreadFs();
    try {
      await rpc.invoke({ sessions: [target] });
    } finally {
      observation[Symbol.dispose]();
      Error.stackTraceLimit = stackTraceLimit;
    }
    expect(rpc.respond).toHaveBeenCalledExactlyOnceWith(true, {
      sessions: [{ ...target, activitySummary: { state: "unavailable", canEnsure: false } }],
    });
    expect(rpc.ensure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(target),
      expect.objectContaining({ sessionId: scope.sessionId }),
    );
    expect(
      observation
        .stacks()
        .filter(({ stack }) => /session-sharing-(?:preparation|facts-read)/.test(stack)),
    ).toEqual([]);
  } finally {
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  }
});

it("uses read access rather than mutation access for cached recaps", async () => {
  const cfg = rolePolicyConfig();
  const state = await createActivityRecapSessionFixture(cfg);
  try {
    const { ensureCanonicalUserProfileForEmail, setCanonicalUserProfileRole } =
      await import("../state/user-profile-writes.js");
    const createProfile = async (label: string, role: "none" | "view") => {
      const profile = await ensureCanonicalUserProfileForEmail(`${label}@example.test`, {
        env: state.env,
      });
      await setCanonicalUserProfileRole(profile.id, role, { env: state.env });
      return profile;
    };
    const owner = await createProfile("recap-owner", "none");
    const hiddenProfile = await createProfile("recap-hidden", "none");
    const viewerProfile = await createProfile("recap-viewer", "view");
    using cleanup = new DisposableStack();
    cleanup.defer((await prepareUserProfileCatalog({ env: state.env })).release);
    const hidden = sharingPolicyClient({ user: hiddenProfile.id });
    const viewer = sharingPolicyClient({ user: viewerProfile.id });
    await upsertSessionEntryCore(scope, {
      visibility: "shared",
      createdActor: {
        type: "human",
        source: "profile",
        id: owner.id,
      },
    });
    const denied = request(cfg, hidden);
    await denied.invoke({ sessions: [target] });
    expect(denied.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(denied.ensure).not.toHaveBeenCalled();
    const allowed = request(cfg, viewer);
    allowed.ensure.mockResolvedValue({ state: "stale", text: "Saved outcome." });
    await allowed.invoke({ sessions: [target] });
    expect(allowed.respond).toHaveBeenCalledWith(true, {
      sessions: [
        {
          ...target,
          activitySummary: { state: "stale", text: "Saved outcome.", canEnsure: false },
        },
      ],
    });
    await upsertSessionEntryCore(scope, { visibility: "draft" });
    allowed.ensure.mockClear();
    allowed.respond.mockClear();
    await allowed.invoke({ sessions: [target] });
    expect(allowed.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(allowed.ensure).not.toHaveBeenCalled();
  } finally {
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  }
});
