import path from "node:path";
import { writeSealedRuntimeProcessFixture } from "../../src/test-utils/sealed-runtime-process-fixture.js";

export async function prepareGatewayMatrixProcessOwner(runtimeRoot: string, fixtureRoot: string) {
  const { runtimeProcessEntrypoints } =
    await import("../../src/infra/runtime-process-entrypoints.js");
  const { resolveRuntimeWorkerUrl } = await import("../../src/infra/runtime-worker-url.js");
  return await writeSealedRuntimeProcessFixture(
    path.join(fixtureRoot, "process-owner"),
    "serviceChildRelay",
    {
      serviceChildRelay: resolveRuntimeWorkerUrl({
        ...runtimeProcessEntrypoints.serviceChildRelay,
        root: runtimeRoot,
      }),
      serviceChildGroupAnchor: resolveRuntimeWorkerUrl({
        ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
        root: runtimeRoot,
      }),
    },
  );
}

export async function createGatewayMatrixProcessSupervisor(bootstrap: string) {
  const { registerSealedRuntimeProcessEntrypoints } =
    await import("../../src/infra/runtime-process-url.js");
  registerSealedRuntimeProcessEntrypoints("serviceChildRelay", bootstrap);
  const { createProcessSupervisor } = await import("../../src/process/supervisor/supervisor.js");
  return createProcessSupervisor();
}
