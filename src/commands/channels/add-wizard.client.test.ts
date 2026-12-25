import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { wizardHandlers } from "../../gateway/server-methods/wizard.js";
import { createWizardSessionTracker } from "../../gateway/server-wizard-sessions.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { createTestConfigSnapshot } from "../test-runtime-config-helpers.js";
import { runChannelsAddWizardFlow } from "./add-wizard.js";

const hoisted = vi.hoisted(() => ({
  persisted: [] as OpenClawConfig[],
  observeWrite: vi.fn<(options?: object) => void>(),
  agents: [
    { id: "main", isDefault: true },
    { id: "helper", isDefault: false },
  ],
}));

vi.mock("../../flows/channel-setup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flows/channel-setup.js")>()),
  createChannelSetupHooks: () => ({ onPostWriteHook: vi.fn(), runPostWriteHooks: vi.fn() }),
  setupChannels: vi.fn(
    async (
      cfg: OpenClawConfig,
      _runtime: unknown,
      _prompter: unknown,
      options: {
        onSelection?: (selection: string[]) => void;
        onAccountId?: (channel: string, accountId: string) => void;
      },
    ) => {
      options.onSelection?.(["whatsapp"]);
      options.onAccountId?.("whatsapp", "default");
      return { ...cfg, channels: { whatsapp: { enabled: true } } };
    },
  ),
}));
vi.mock("../agents.config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents.config.js")>()),
  buildAgentSummaries: vi.fn(async () => hoisted.agents),
}));
vi.mock("./plugin-config-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-config-persistence.js")>()),
  persistChannelPluginConfig: vi.fn(
    async ({ cfg, writeOptions }: { cfg: OpenClawConfig; writeOptions?: object }) => {
      hoisted.observeWrite(writeOptions);
      hoisted.persisted.push(cfg);
      return { path: "/tmp/openclaw.json" };
    },
  ),
}));

afterEach(() => {
  hoisted.persisted.length = 0;
  vi.clearAllMocks();
});

const runtime = createNonExitingRuntime();

it.each([
  { name: "a Gateway client", clientHosted: true },
  { name: "the terminal", clientHosted: false },
])("routes a targeted channel to the setup agent from $name", async ({ clientHosted }) => {
  const config: OpenClawConfig = { gateway: { mode: "remote" } };
  const prompter = createWizardPrompter(
    { confirm: vi.fn(async () => true) },
    { selectValues: ["helper"] },
  );
  const onConfigured = vi.fn();

  await runChannelsAddWizardFlow({
    writeSnapshot: { snapshot: createTestConfigSnapshot(config), writeOptions: {} },
    agentId: "helper",
    runtime,
    prompter,
    initialChannel: "whatsapp",
    deferDeviceLinkToClient: clientHosted,
    onConfigured,
  });

  expect(hoisted.persisted.at(-1)?.bindings).toEqual([
    { agentId: "helper", match: { channel: "whatsapp", accountId: "default" } },
  ]);
  expect(onConfigured).toHaveBeenCalledWith([{ channel: "whatsapp", accountId: "default" }]);
  const steps = [prompter.intro, prompter.outro, prompter.note, prompter.select];
  for (const step of steps) {
    expect(vi.mocked(step).mock.calls.length > 0).toBe(!clientHosted);
  }
});

it("reports a hosted WhatsApp account after the Gateway applies the saved config", async () => {
  const persisted = Promise.withResolvers<void>();
  let apply: (() => void) | undefined;
  hoisted.observeWrite.mockImplementationOnce((writeOptions) => {
    const claim = writeOptions && getRuntimeConfigWriteApplication(writeOptions)?.claim();
    apply = () => claim?.settle("applied");
    persisted.resolve();
  });
  const channelWizardRunner: GatewayRequestContext["channelWizardRunner"] = (opts, wizardRuntime) =>
    runChannelsAddWizardFlow({
      ...opts,
      writeSnapshot: { snapshot: createTestConfigSnapshot({}), writeOptions: {} },
      agentId: "helper",
      runtime: wizardRuntime,
      prompter: createWizardPrompter(),
      initialChannel: "whatsapp",
      deferDeviceLinkToClient: true,
    });
  const context = { ...createWizardSessionTracker(), channelWizardRunner } as GatewayRequestContext;
  const mark = vi.fn(() => true);
  context.markChannelRemoval = mark;
  const flow = expectDefined(
    wizardHandlers["wizard.start"],
    "wizard.start",
  )({
    req: { type: "req", id: "start", method: "wizard.start" },
    params: { flow: "channels", channel: "whatsapp" },
    context,
    client: null,
    respond: vi.fn(),
    isWebchatConnect: () => false,
  });
  await persisted.promise;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  try {
    expect(mark).not.toHaveBeenCalled();
  } finally {
    apply?.();
    await flow;
  }
  expect(mark).toHaveBeenCalledWith("whatsapp", "default", "readded");
});
