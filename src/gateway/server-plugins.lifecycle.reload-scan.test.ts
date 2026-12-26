import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { captureEnv } from "../test-utils/env.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { clearInstanceBindingProbeCoordinators } from "./server-plugins.lifecycle.test-fixtures.js";
import {
  installInstanceBindingConfigIo,
  prepareInstanceBindingFixture,
} from "./server-plugins.lifecycle.test-support.js";
import {
  connectWebchatClient,
  installGatewayTestHooks,
  rpcReq,
  startTestGatewayServer,
} from "./test-helpers.server.js";

vi.mock("./server-runtime-services.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-runtime-services.js")>()),
  scheduleGatewayPostReadyMaintenance: () => {},
}));

vi.doUnmock("../plugins/loader.js");
installGatewayTestHooks({ scope: "suite" });
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
installInstanceBindingConfigIo();

it("reloads an edited plugin after scanning installed plugins once", async () => {
  const fixture = await prepareInstanceBindingFixture(tempDirs.make("openclaw-reload-scan-"));
  const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
  const server = await startTestGatewayServer(claim, {
    auth: { mode: "none" },
    controlUiEnabled: false,
  });
  const env = captureEnv(["OPENCLAW_PLUGIN_LIFECYCLE_TRACE"]);
  const consoleError = console.error.bind(console);
  const trace = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] !== "string" || !args[0].startsWith("[plugins:lifecycle]")) {
      consoleError(...args);
    }
  });
  let socket: Awaited<ReturnType<typeof connectWebchatClient>> | undefined;
  try {
    await server.startupSettled;
    await waitForGatewayStartup(claim.port);
    socket = await connectWebchatClient({ port: claim.port, scopes: ["operator.admin"] });
    const manifestPath = path.join(
      fixture.bundledRoot,
      "instance-binding-probe",
      "openclaw.plugin.json",
    );
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, name: "Edited plugin" }));

    process.env.OPENCLAW_PLUGIN_LIFECYCLE_TRACE = "1";
    const reload = await rpcReq(
      socket,
      "plugins.reload",
      { plugins: [{ pluginId: "instance-binding-probe" }] },
      120_000,
    );
    const sharedScans = trace.mock.calls.filter(
      ([line]) =>
        typeof line === "string" &&
        line.includes('phase="discovery scan"') &&
        line.includes('scope="shared"'),
    );

    expect(reload.ok, JSON.stringify(reload)).toBe(true);
    expect(getGatewayPluginMetadataSnapshot()?.byPluginId.get("instance-binding-probe")?.name).toBe(
      "Edited plugin",
    );
    expect(sharedScans).toHaveLength(1);
  } finally {
    trace.mockRestore();
    env.restore();
    socket?.close();
    await server.close({ reason: "plugin reload scan fixture complete" });
    clearInstanceBindingProbeCoordinators();
    delete process.env.OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR;
  }
}, 120_000);
