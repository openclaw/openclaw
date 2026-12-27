import { pluginCohortPublicationContext } from "../infra/update-plugin-cohort-context.js";
import type { PluginCohortConfigFileIntent } from "../infra/update-plugin-cohort-schema.js";
import type { ConfigFileWritePathSnapshot } from "./io.write-path.types.js";
import type { ConfigFileSnapshot } from "./types.js";

export function prepareRootPluginCohortIntent(
  snapshot: Pick<ConfigFileSnapshot, "path" | "raw">,
  pathSnapshot: ConfigFileWritePathSnapshot,
  afterRaw: string,
  assertCurrent: () => void,
): void {
  preparePluginCohortConfigPublication(
    {
      rootConfigPath: snapshot.path,
      filePath: snapshot.path,
      targetPath: pathSnapshot.targetPath,
      pathSnapshot,
      beforeRaw: snapshot.raw,
      afterRaw,
    },
    assertCurrent,
  );
}

export function preparePluginCohortConfigPublication(
  file: PluginCohortConfigFileIntent,
  assertWriterCurrent: () => void,
): void {
  const capture = pluginCohortPublicationContext.getStore();
  if (!capture || file.beforeRaw === file.afterRaw) {
    return;
  }
  capture.prepareConfigPublication(file, assertWriterCurrent);
}
