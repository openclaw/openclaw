import { vi } from "vitest";
import * as inspect from "./inspect.js";
import * as service from "./service.js";

export function mockSiblingSystemdGateway(params: { entrypoint: string; unitPath: string }) {
  const sibling = { live: true };
  vi.spyOn(inspect, "listManagedOpenClawGatewayServices").mockResolvedValue({
    services: [
      {
        platform: "linux",
        label: "openclaw-gateway-sibling.service",
        detail: "sibling profile",
        scope: "user",
        sourcePath: params.unitPath,
      },
    ],
    errors: [],
  });
  const read = service.readGatewayServiceState;
  vi.spyOn(service, "readGatewayServiceState").mockImplementation(async (gateway, input) => {
    if (input?.systemdReadTarget?.unitPath !== params.unitPath) {
      return await read(gateway, input);
    }
    return {
      installed: true,
      loadState: { status: "loaded" },
      running: sibling.live,
      env: input.env ?? {},
      command: {
        programArguments: [process.execPath, params.entrypoint, "gateway", "--port", "19789"],
        environment: { OPENCLAW_PROFILE: "sibling" },
        sourcePath: params.unitPath,
      },
      runtime: { status: sibling.live ? "running" : "stopped" },
    };
  });
  return sibling;
}
