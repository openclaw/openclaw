import fs from "node:fs";
import path from "node:path";

export const STATE_SCHEMA_INLINE_PLUGIN_NAME = "openclaw:inline-state-schemas";

const STATE_SCHEMA_MODULES = [
  {
    modulePath: "extensions/logbook/src/logbook-postgres-schema.ts",
    schemaPath: "extensions/logbook/src/logbook-schema.postgres.sql",
    exportName: "LOGBOOK_POSTGRES_SCHEMA_SQL",
  },
  {
    modulePath: "extensions/workboard/src/workboard-postgres-schema.ts",
    schemaPath: "extensions/workboard/src/workboard-schema.postgres.sql",
    exportName: "WORKBOARD_POSTGRES_SCHEMA_SQL",
  },
  {
    modulePath: "extensions/workboard/src/workboard-postgres-schema-v4.ts",
    schemaPath: "extensions/workboard/src/workboard-schema-v4.postgres.sql",
    exportName: "WORKBOARD_POSTGRES_SCHEMA_V4_SQL",
  },
  {
    modulePath: "extensions/team-reports/src/store-postgres-schema.ts",
    schemaPath: "extensions/team-reports/src/team-reports-schema.postgres.sql",
    exportName: "TEAM_REPORTS_POSTGRES_SCHEMA_SQL",
  },
  {
    modulePath: "src/state/openclaw-state-schema.ts",
    schemaPath: "src/state/openclaw-state-schema.sql",
    exportName: "OPENCLAW_STATE_SCHEMA_SQL",
  },
  {
    modulePath: "src/state/openclaw-agent-schema.ts",
    schemaPath: "src/state/openclaw-agent-schema.sql",
    exportName: "OPENCLAW_AGENT_SCHEMA_SQL",
  },
] as const;

export const STATE_SCHEMA_GENERATOR_INPUTS = STATE_SCHEMA_MODULES.map(
  ({ schemaPath }) => schemaPath,
);

/** Inline canonical schema bytes so bundled consumers need no SQL asset. */
export function createStateSchemaInlinePlugin(rootDir = process.cwd()) {
  const schemasByModulePath = new Map(
    STATE_SCHEMA_MODULES.map((schema) => [path.resolve(rootDir, schema.modulePath), schema]),
  );
  const cacheKeyForSchema = ({ id }: { id: string }) => {
    const schema = schemasByModulePath.get(path.resolve(id));
    return schema ? fs.readFileSync(path.resolve(rootDir, schema.schemaPath), "utf8") : undefined;
  };

  return {
    name: STATE_SCHEMA_INLINE_PLUGIN_NAME,
    configureVitest(context: {
      defineCacheKeyGenerator(callback: typeof cacheKeyForSchema): void;
    }) {
      context.defineCacheKeyGenerator(cacheKeyForSchema);
    },
    load(this: { addWatchFile(id: string): void }, id: string) {
      const schema = schemasByModulePath.get(path.resolve(id));
      if (!schema) {
        return null;
      }
      const schemaPath = path.resolve(rootDir, schema.schemaPath);
      this.addWatchFile(schemaPath);
      return {
        code: `export const ${schema.exportName} = ${JSON.stringify(fs.readFileSync(schemaPath, "utf8"))};\n`,
        moduleType: "js" as const,
      };
    },
  };
}
