import { afterEach, expect, it, vi } from "vitest";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { activateSavedSignInOnGateway, modelsAuthActivateCommand } from "./auth-activate.js";

const mocks = vi.hoisted(() => ({ callGateway: vi.fn() }));
vi.mock("../../gateway/call.js", () => ({ callGateway: mocks.callGateway }));
// mock-isolation: Keep provider setup and credential writes outside this reporting fixture.
vi.mock("../../system-agent/setup-inference.js", () => ({
  activateSetupInference: async () => ({
    ok: true,
    modelRef: "sample/chat",
    lines: ["Connection verified"],
  }),
}));
vi.mock("./auth-refresh.js", () => ({
  refreshRunningGatewayAuthState: async () => "refreshed",
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("asks the running Gateway to activate the exact saved sign-in for one agent", async () => {
  const state = await createOpenClawTestState({ label: "activate-online" });
  try {
    const workspace = state.workspaceDir;
    const write = (reloadMode?: "off") =>
      state.writeConfig({
        agents: { ownership: "explicit", entries: { main: { workspace }, writer: { workspace } } },
        ...(reloadMode ? { gateway: { reload: { mode: reloadMode } } } : {}),
      });
    await write();
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const request = vi.fn(
      async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({
        ok: true,
        lines: ["Verified"],
      }),
    );
    let ownerConfigPath = state.configPath;
    const requestOwner = async (method: string, params: Record<string, unknown>) =>
      method === "config.get" ? { path: ownerConfigPath } : request(method, params);
    const activate = () =>
      activateSavedSignInOnGateway(
        { profileId: "openai:work", agent: "writer" },
        runtime,
        requestOwner as never,
      );

    await activate();
    expect(request).toHaveBeenCalledExactlyOnceWith("openclaw.setup.activate", {
      kind: "saved-auth:openai%3Awork",
      agentId: "writer",
      activationConfirmed: true,
    });
    expect(runtime.log.mock.calls.flat()).toEqual([
      "Verified",
      "Saved sign-in activated for writer: openai:work",
    ]);

    request.mockResolvedValueOnce({ ok: false, error: "The account was rejected." });
    await expect(activate()).rejects.toThrow("The account was rejected.");

    request.mockClear();
    await write("off");
    await expect(activate()).rejects.toThrow("gateway.reload.mode=off");
    expect(request).not.toHaveBeenCalled();

    ownerConfigPath = state.path("another.json");
    await expect(activate()).rejects.toThrow("Nothing was sent");
    expect(request).not.toHaveBeenCalled();
  } finally {
    await state.cleanup();
  }
});

it.each([
  { name: "applied account", appliedHash: "saved", profile: "replacement", activated: true },
  { name: "reload disabled", appliedHash: "old", profile: "replacement", activated: false },
  { name: "another account selected", appliedHash: "saved", profile: "other", activated: false },
  { name: "lost acknowledgement", appliedHash: null, profile: "replacement", activated: false },
])(
  "reports the saved sign-in accurately with $name",
  async ({ appliedHash, profile, activated }) => {
    const state = await createOpenClawTestState({ label: "activate-saved-sign-in" });
    try {
      await state.writeConfig({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      if (appliedHash === null) {
        mocks.callGateway.mockRejectedValue(new Error("connection closed"));
      } else {
        mocks.callGateway.mockResolvedValue({
          config: { agents: { entries: { main: { model: `sample/chat@${profile}` } } } },
          configRevisionHash: "saved",
          appliedConfigHash: appliedHash,
        });
      }
      vi.stubEnv("OPENCLAW_PROFILE", "default");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      await modelsAuthActivateCommand({ profileId: "replacement", agent: "main" }, runtime);
      const output = runtime.log.mock.calls.flat().join("\n");
      expect(output).toContain("Connection verified");
      if (activated) {
        expect(output).toContain("Saved sign-in activated");
      } else {
        expect(output).not.toContain("Saved sign-in activated");
        expect(output).toContain("verified and saved");
        expect(output).toContain("`openclaw --profile default gateway restart`");
      }
    } finally {
      await state.cleanup();
    }
  },
);
