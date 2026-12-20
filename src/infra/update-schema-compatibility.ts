import {
  checkTargetDatabaseSchemasForContexts,
  hasSchemaRefusal,
} from "../cli/update-cli/schema-preflight.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";

type UpdateTargetSchemaCompatibility =
  | { compatible: true }
  | { compatible: false; reason: "incompatible" | "indeterminate" | "inspection-failed" };

export async function checkUpdateTargetSchemaCompatibility(params: {
  cfg: OpenClawConfig;
  schemaVersions: OpenClawSchemaVersions | undefined;
  env?: NodeJS.ProcessEnv;
}): Promise<UpdateTargetSchemaCompatibility> {
  if (!params.schemaVersions) {
    return { compatible: true };
  }
  try {
    const schemas = await checkTargetDatabaseSchemasForContexts(params.schemaVersions, [
      { config: params.cfg, env: params.env ?? process.env },
    ]);
    if (schemas.incompatible.length > 0) {
      return { compatible: false, reason: "incompatible" };
    }
    if (hasSchemaRefusal(schemas)) {
      return { compatible: false, reason: "indeterminate" };
    }
    return { compatible: true };
  } catch {
    return { compatible: false, reason: "inspection-failed" };
  }
}
