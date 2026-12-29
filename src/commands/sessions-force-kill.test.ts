import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMockCallOutput } from "../cli/test-runtime-capture.js";
import { createNonExitingRuntimeEnv } from "../test-utils/plugin-runtime-env.js";
import { sessionsForceKillCommand } from "./sessions-force-kill.js";

const mocks = vi.hoisted(() => ({ callGateway: vi.fn() }));

vi.mock("../cli/gateway-rpc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/gateway-rpc.js")>()),
  callGatewayFromCliWithTransport: mocks.callGateway,
}));

function receipt(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    found: true,
    sessionKey: "agent:main:main",
    subagentsSignalled: 1,
    subagentsPending: 0,
    turnsSignalled: 2,
    turnsFinishing: 0,
    turnsReleasing: 0,
    runsStopped: 1,
    queuedCancelled: 1,
    resultsPending: 0,
    failures: [],
    ...extra,
  };
}

describe("sessionsForceKillCommand", () => {
  let runtime: ReturnType<typeof createNonExitingRuntimeEnv>;
  const run = (opts: Partial<Parameters<typeof sessionsForceKillCommand>[0]> = {}) =>
    sessionsForceKillCommand({ key: "agent:main:main", ...opts }, runtime);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.callGateway.mockReset();
    runtime = createNonExitingRuntimeEnv();
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    undefined,
    null,
    {},
    { ok: true },
    { ok: false, found: true, sessionKey: "agent:main:main" },
    { ...receipt(), found: false },
    { ...receipt(), storeUnanswered: "yes" },
    { ...receipt(), sessionKey: 7 },
    { ...receipt(), failures: "none" },
    { ...receipt(), failures: [1] },
    { ...receipt(), turnsSignalled: "2" },
    { ...receipt(), subagentsPending: undefined },
    { ...receipt(), runsStopped: undefined },
    { ...receipt(), resultsPending: null },
  ])("rejects a malformed sessions.forceKill reply %j", async (reply) => {
    const message =
      "Gateway sessions.forceKill reply did not include a valid force-kill receipt. Try again, or contact the Gateway administrator if the problem persists.";
    for (const flags of [{}, { json: true }]) {
      mocks.callGateway.mockResolvedValueOnce(reply);
      await expect(run(flags)).rejects.toMatchObject({
        name: "ExpectedCliError",
        message,
        humanOutput: message,
        machineOutput: message,
      });
      expect(runtime.log).not.toHaveBeenCalled();
      expect(runtime.error).not.toHaveBeenCalled();
      expect(runtime.writeJson).not.toHaveBeenCalled();
      expect(runtime.exit).not.toHaveBeenCalled();
    }
  });

  it("renders a valid force-kill receipt", async () => {
    mocks.callGateway.mockResolvedValueOnce(receipt({ failures: ["one helper"] }));
    await run();
    expect(mocks.callGateway).toHaveBeenCalledOnce();
    const output = getMockCallOutput(vi.mocked(runtime.log));
    expect(output).toContain("Force-kill sent to session agent:main:main.");
    expect(output).toContain("Turns told to stop: 2.");
    expect(output).toContain("Some work could not be stopped: one helper");
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("prints a valid receipt as JSON", async () => {
    const reply = receipt();
    mocks.callGateway.mockResolvedValueOnce(reply);
    await run({ json: true });
    expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(reply, 2);
    expect(runtime.exit).not.toHaveBeenCalled();
  });
});
