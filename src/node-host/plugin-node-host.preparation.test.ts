import { afterEach, expect, it, vi } from "vitest";
import { registerComputerUseProvider } from "../plugins/computer-use-registration.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import type { OpenClawPluginNodeHostCommand } from "../plugins/types.node-host.js";
import { registerCommands } from "./node-host-command.fixture.test-support.js";
import {
  ensureNodeHostPluginRegistry,
  listRegisteredNodeHostCapsAndCommands,
} from "./plugin-node-host.js";
import { resetNodeHostPluginRegistry } from "./plugin-node-host.test-support.js";

const loader = vi.hoisted(() => ({ load: vi.fn() }));
// mock-isolation: qualify command preparation against a cold registry without loading unrelated plugins.
vi.mock("../plugins/loader.js", () => ({ loadPluginRegistryHandle: loader.load }));

afterEach(() => {
  resetNodeHostPluginRegistry();
  resetPluginRuntimeStateForTest();
});

it("prepares a desktop-only companion's cold provider without advertising computer commands", async () => {
  let available = false;
  const prepare = vi.fn(() => {
    available = true;
  });
  const commands: OpenClawPluginNodeHostCommand[] = [];
  registerComputerUseProvider(
    { registerNodeHostCommand: (command) => commands.push(command) },
    {
      id: "fixture",
      label: "Fixture",
      supportsRevocableDesktop: true,
      capabilities: () => ({
        contractVersion: 2,
        provider: { id: "fixture", label: "Fixture", generation: "generation-1" },
        actions: ["screenshot"],
        targets: ["screen"],
        deliveryModes: ["foreground"],
        observations: ["image"],
        features: { recording: false, agentCursor: false, multiDisplay: false },
      }),
      isAvailable: () => available,
      prepare,
      openExecution: async () => {
        throw new Error("preparation must not open an execution");
      },
    },
  );
  const registry = registerCommands(...commands);
  loader.load.mockReturnValue(registry);
  const context = { config: {}, env: {} };
  expect(listRegisteredNodeHostCapsAndCommands(context).commands).toEqual([]);
  const commandAllowlist = new Set(["desktop.stream"]);
  await ensureNodeHostPluginRegistry({ ...context, commandAllowlist });
  expect(prepare).toHaveBeenCalledOnce();
  expect(listRegisteredNodeHostCapsAndCommands(context, { commandAllowlist })).toEqual({
    caps: [],
    commands: [],
    nodePluginTools: [],
  });
  expect(listRegisteredNodeHostCapsAndCommands(context).commands).toEqual([
    "computer.act",
    "screen.snapshot",
  ]);
});
