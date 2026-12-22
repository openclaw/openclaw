import { beforeEach, expect, it, vi } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { publishSessionPatchAccessProgramNotice } from "./sessions-access-program-notice.js";

const mocks = vi.hoisted(() => ({
  catalog: vi.fn<() => Promise<ModelsListResult>>(),
  persist: vi.fn<() => Promise<boolean>>(),
  acquireLease: vi.fn(),
  lease: { assertCurrent: vi.fn(), release: vi.fn() },
}));
// mock-isolation: Catalog acquisition and transcript writes have independent integration coverage.
vi.mock("./models-list-result.js", () => ({ buildModelsListResult: mocks.catalog }));
// mock-isolation: Verify notice selection without opening a session database.
vi.mock("../../agents/access-program-notice.js", () => ({
  persistAccessProgramFallbackNotice: mocks.persist,
}));
// mock-isolation: Storage tests exercise the transcript lease; selection checks its retained authority.
vi.mock("../../config/sessions/transcript-lease.js", () => ({
  acquireTranscriptLease: mocks.acquireLease,
}));

const config: OpenClawConfig = {
  agents: {
    defaults: {
      model: "openai/fixture",
      models: { "openai/fixture": { agentRuntime: { id: "openclaw" } } },
    },
  },
};
function fixture(previous: CyberAccessProgram | undefined, program: CyberAccessProgram) {
  return {
    config,
    context: {
      getRuntimeConfig: () => config,
      loadGatewayModelCatalogSnapshot: async () => {
        throw new Error("Unexpected catalog I/O in notice selection test");
      },
      logGateway: { debug: () => {} },
    },
    agentId: "main",
    sessionKey: "agent:main:notice",
    storePath: "/fixture/sessions",
    entry: {
      sessionId: "session-a",
      updatedAt: 1,
      modelProvider: "openai",
      model: "fixture",
      cyberAccessProgram: program,
    },
    previous,
    requesterProfileId: "requester",
    assertCurrent: vi.fn(),
  };
}
function catalog(programs: CyberAccessProgram[] | undefined): ModelsListResult {
  return {
    models: [
      {
        id: "fixture",
        name: "Fixture",
        provider: "openai",
        agentRuntime: { id: "openclaw", source: "implicit" },
        ...(programs ? { availableAccessPrograms: { cyber: programs } } : {}),
      },
    ],
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.lease.assertCurrent.mockReset();
  mocks.acquireLease.mockResolvedValue(mocks.lease);
  mocks.persist.mockResolvedValue(true);
});
it.each([
  ["daybreak_blue", "standard", ["standard"]],
  ["daybreak_red", "daybreak_blue", ["standard", "daybreak_blue"]],
  ["daybreak_blue", "standard", ["standard", "daybreak_red"]],
  ["daybreak_blue", "standard", []],
] as const)("records unsupported %s falling back to %s", async (previous, program, programs) => {
  mocks.catalog.mockResolvedValue(catalog([...programs]));
  const params = fixture(previous, program);
  await publishSessionPatchAccessProgramNotice(params);
  expect(mocks.persist).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: expect.objectContaining({
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionId: "session-a",
        storePath: params.storePath,
      }),
      fallback: { previous, program },
      assertCurrent: expect.any(Function),
    }),
  );
  expect(mocks.lease.release).toHaveBeenCalledOnce();
});
it.each([
  ["standard", "daybreak_red", ["daybreak_red"]],
  ["daybreak_blue", "daybreak_red", ["standard", "daybreak_red"]],
] as const)(
  "does not label an explicit upgrade from %s to %s as automatic fallback",
  async (previous, program, programs) => {
    mocks.catalog.mockResolvedValue(catalog([...programs]));
    await publishSessionPatchAccessProgramNotice(fixture(previous, program));
    expect(mocks.persist).not.toHaveBeenCalled();
  },
);
it("does not publish after its transcript lease is revoked during catalog preparation", async () => {
  mocks.catalog.mockImplementationOnce(async () => {
    mocks.lease.assertCurrent.mockImplementation(() => {
      throw new Error("transcript lease revoked");
    });
    return catalog(["standard"]);
  });
  await publishSessionPatchAccessProgramNotice(fixture("daybreak_blue", "standard"));
  expect(mocks.persist).not.toHaveBeenCalled();
  expect(mocks.lease.release).toHaveBeenCalledOnce();
});
it.each([undefined, ["standard", "daybreak_blue"]] as const)(
  "does not label unknown or valid choices unavailable: %s",
  async (programs) => {
    mocks.catalog.mockResolvedValue(catalog(programs ? [...programs] : undefined));
    await publishSessionPatchAccessProgramNotice(fixture("daybreak_blue", "standard"));
    expect(mocks.persist).not.toHaveBeenCalled();
  },
);
it("keeps an unchanged choice quiet without reading the catalog", async () => {
  await publishSessionPatchAccessProgramNotice(fixture("standard", "standard"));
  expect(mocks.catalog).not.toHaveBeenCalled();
  expect(mocks.persist).not.toHaveBeenCalled();
});
it("keeps an already-compatible inherited default quiet", async () => {
  const result = catalog(["daybreak_red"]);
  result.models[0]!.cyberAccessProgramDefault = "daybreak_red";
  mocks.catalog.mockResolvedValue(result);
  await publishSessionPatchAccessProgramNotice(fixture(undefined, "daybreak_red"));
  expect(mocks.persist).not.toHaveBeenCalled();
});

it("preserves source revocation instead of writing a notice", async () => {
  const params = fixture("daybreak_blue", "standard");
  params.assertCurrent.mockImplementation(() => {
    throw new Error("source revoked");
  });
  await expect(publishSessionPatchAccessProgramNotice(params)).rejects.toThrow("source revoked");
  expect(mocks.persist).not.toHaveBeenCalled();
});
