import { expect, it, vi } from "vitest";
import { startWizardGateway } from "./gateway-wizard.test-support.js";

const wizard = vi.hoisted(() => ({
  loadHandlers: vi.fn(),
  setup: vi.fn(async () => undefined),
  channels: vi.fn(async () => undefined),
}));

// mock-isolation: count handler evaluation while keeping the Gateway and RPC dispatch real.
vi.mock("./server-methods/wizard.js", async (importOriginal) => {
  wizard.loadHandlers();
  return importOriginal<typeof import("./server-methods/wizard.js")>();
});
// mock-isolation: exercise the default setup runner without configuring local providers.
vi.mock("../wizard/setup.js", () => ({ runSetupWizard: wizard.setup }));
// mock-isolation: exercise the default channel runner without configuring channel accounts.
vi.mock("../commands/channels/add-wizard.js", () => ({ runChannelsSetupWizard: wizard.channels }));

it("loads wizard handlers on the first wizard request", { timeout: 90_000 }, async () => {
  await using gateway = await startWizardGateway({});
  const client = await gateway.connect();
  expect(wizard.loadHandlers).not.toHaveBeenCalled();

  const setup = await client.request("wizard.start", { mode: "local" });
  expect(setup).toMatchObject({ done: true, status: "done" });
  expect(wizard.setup).toHaveBeenCalledTimes(1);
  expect(wizard.channels).not.toHaveBeenCalled();

  const channels = await client.request("wizard.start", { flow: "channels" });
  expect(channels).toMatchObject({ done: true, status: "done" });
  expect(wizard.channels).toHaveBeenCalledTimes(1);
  expect(wizard.loadHandlers).toHaveBeenCalledTimes(1);
});
