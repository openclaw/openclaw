import path from "node:path";
import { vi } from "vitest";
import { writeLauncher } from "../update/launcher.js";
import * as inspect from "./inspect.js";
import * as service from "./service.js";

export async function mockSiblingSystemdGateway(params: { prefix: string; unitDir: string }) {
  await writeLauncher(params.prefix);
  const sibling = { live: true };
  const units: Record<string, { profile: string; entrypoint: string; live: () => boolean }> = {
    "openclaw-gateway.service": {
      profile: "default",
      entrypoint: path.join(params.prefix, "openclaw-launcher.mjs"),
      live: () => true,
    },
    "openclaw-gateway-sibling.service": {
      profile: "sibling",
      entrypoint: path.join(params.prefix, "openclaw", "dist", "index.js"),
      live: () => sibling.live,
    },
  };
  vi.spyOn(inspect, "listManagedOpenClawGatewayServices").mockResolvedValue({
    services: Object.keys(units).map((label) => ({
      platform: "linux" as const,
      label,
      detail: label,
      scope: "user" as const,
      sourcePath: path.join(params.unitDir, label),
    })),
    errors: [],
  });
  const read = service.readGatewayServiceState;
  vi.spyOn(service, "readGatewayServiceState").mockImplementation(async (gateway, input) => {
    const unitPath =
      input?.systemdReadTarget?.unitPath ?? path.join(params.unitDir, "openclaw-gateway.service");
    const unitName = path.basename(unitPath);
    const unit = units[unitName];
    if (!unit) {
      return await read(gateway, input);
    }
    const { profile, entrypoint, live } = unit;
    return {
      installed: true,
      loadState: { status: "loaded" },
      running: live(),
      env: input?.env ?? {},
      command: {
        programArguments: [process.execPath, entrypoint, "gateway"],
        environment: { OPENCLAW_PROFILE: profile },
        sourcePath: unitPath,
      },
      runtime: {
        status: live() ? "running" : "stopped",
        systemd: { scope: "user", unit: unitName, managerUid: process.getuid?.() ?? 1000 },
      },
    };
  });
  return sibling;
}
