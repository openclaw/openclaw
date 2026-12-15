import { AsyncLocalStorage } from "node:async_hooks";
import type {
  PluginCohortConfigFileIntent,
  PluginCohortRecoveryWriteBinding,
} from "./update-plugin-cohort-schema.js";

export type PluginCohortPublicationContext = PluginCohortRecoveryWriteBinding & {
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
  prepareConfigPublication: (
    file: PluginCohortConfigFileIntent,
    assertWriterCurrent: () => void,
  ) => void;
};

export const pluginCohortPublicationContext =
  new AsyncLocalStorage<PluginCohortPublicationContext>();
