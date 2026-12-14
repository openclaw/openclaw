import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AdmittedRunContext } from "../admitted-run-context.js";

const broker = vi.hoisted(() => ({
  requestApproval: vi.fn(),
  waitForApproval: vi.fn(),
}));
const written = vi.hoisted(() => ({
  config: undefined as OpenClawConfig | undefined,
  active: undefined as OpenClawConfig | undefined,
}));

vi.mock("./gateway-approval-broker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-approval-broker.js")>()),
  createGatewayApprovalBroker: () => broker,
}));
vi.mock("../tools/gateway-caller-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/gateway-caller-context.js")>()),
  createAdmittedGatewayToolCallerIdentity: () => undefined,
  withGatewayToolCallerIdentity: async (_identity: unknown, run: () => Promise<unknown>) =>
    await run(),
}));
vi.mock("../../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/mutate.js")>()),
  mutateConfigFileWithRetry: async (params: { mutate: (draft: OpenClawConfig) => void }) => {
    const draft: OpenClawConfig = { agents: { entries: { main: { name: "Main" } } } };
    params.mutate(draft);
    written.config = draft;
    // Like the Gateway reloader: the saved config becomes active after the write returns.
    setTimeout(() => {
      written.active = draft;
    }, 150);
  },
}));
vi.mock("../../config/runtime-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/runtime-snapshot.js")>()),
  readRuntimeConfig: () => written.active ?? { agents: { entries: { main: { name: "Main" } } } },
}));

const { offerNativeRuntimeConsent } = await import("./native-consent-offer.js");

const offer = (sessionId: string) =>
  offerNativeRuntimeConsent({
    config: { agents: { entries: { main: { name: "Main" } } } },
    harness: { id: "acp-antigravity", label: "Google Antigravity" },
    ownerPluginId: "acpx",
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:dashboard:${sessionId}`,
    admittedRunContext: {} as AdmittedRunContext,
    turnSource: { channel: "telegram" },
    assertActive: () => {},
  });

beforeEach(() => {
  broker.requestApproval.mockReset().mockResolvedValue({ id: "approval-1" });
  broker.waitForApproval.mockReset();
  written.config = undefined;
  written.active = undefined;
});

it("remembers consent for the agent when the owner chooses Always allow", async () => {
  broker.waitForApproval.mockResolvedValue({ decision: "allow-always" });
  await expect(offer("allow")).resolves.toBe(true);
  // The caller re-runs preflight from the runtime config right away.
  expect(written.active?.agents?.entries?.main?.nativeRuntimeConsent).toEqual(["acp-antigravity"]);
  expect(broker.requestApproval).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Use Google Antigravity’s native permissions?",
      allowedDecisions: ["allow-always", "deny"],
    }),
  );
  expect(written.config?.agents?.entries?.main).toEqual({
    name: "Main",
    nativeRuntimeConsent: ["acp-antigravity"],
  });
});

it("asks once per chat and writes nothing when declined or unanswered", async () => {
  broker.waitForApproval.mockResolvedValue({ decision: "deny" });
  await expect(offer("deny")).resolves.toBe(false);
  await expect(offer("deny")).resolves.toBe(false);
  expect(broker.requestApproval).toHaveBeenCalledTimes(1);

  broker.waitForApproval.mockResolvedValue({ decision: null });
  await expect(offer("expired")).resolves.toBe(false);
  broker.requestApproval.mockRejectedValue(new Error("no approval route"));
  await expect(offer("unroutable")).resolves.toBe(false);
  expect(written.config).toBeUndefined();
});
