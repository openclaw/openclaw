import type { TestProject } from "vitest/node";
import type { ControlUiE2eBuildIdentity } from "../../ui/src/test-helpers/control-ui-e2e-shared-preview.ts";
import {
  startBuiltControlUiE2eServer,
  startBundledControlUiE2eServer,
} from "../../ui/src/test-helpers/control-ui-e2e.ts";
import { prepareNativeControlUiPluginFixtures } from "../../ui/src/test-helpers/control-ui-plugin-fixture.ts";
import { workboardUi } from "../../ui/src/test-helpers/control-ui-workboard-fixture.ts";
import { createTempDirTracker } from "../helpers/temp-dir.ts";

declare module "vitest" {
  export interface ProvidedContext {
    controlUiE2eServerBaseUrl: string | null;
    controlUiE2eServerBuildInfo: ControlUiE2eBuildIdentity | null;
  }
}

export default async function setup(project: TestProject) {
  const root = project.vitest.getRootProject();
  if (root.getProvidedContext().controlUiE2eServerBaseUrl !== undefined) {
    return undefined;
  }
  const { available } = project.getProvidedContext().controlUiE2eChromium;
  if (!available) {
    root.provide("controlUiE2eServerBaseUrl", null);
    return undefined;
  }

  const prebuilt = root.getProvidedContext().controlUiE2ePrebuiltAssets;
  const nativePluginBuilds = prebuilt
    ? []
    : (await prepareNativeControlUiPluginFixtures(workboardUi.nativePlugins)).preparedBuilds;
  const tempDirs = createTempDirTracker();
  const buildRoot = prebuilt?.root ?? tempDirs.make("openclaw-ui-e2e-");
  const startServer = prebuilt
    ? startBuiltControlUiE2eServer(buildRoot, undefined, undefined, "identity")
    : startBundledControlUiE2eServer(buildRoot);
  const server = await startServer.catch(async (error: unknown) => {
    try {
      tempDirs.cleanup();
    } catch {}
    throw error;
  });
  try {
    root.provide("controlUiE2eServerBuildInfo", prebuilt?.buildInfo ?? null);
    root.provide("controlUiE2eNativePluginBuilds", nativePluginBuilds);
    root.provide("controlUiE2eBuildRoot", buildRoot);
    root.provide("controlUiE2eServerBaseUrl", server.baseUrl);
    return async () => {
      try {
        await server.close();
      } finally {
        tempDirs.cleanup();
      }
    };
  } catch (error) {
    await server.close().catch(() => {});
    try {
      tempDirs.cleanup();
    } catch {}
    throw error;
  }
}
