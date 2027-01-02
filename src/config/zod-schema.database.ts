import { z } from "zod";
import { projectConfigFieldMetadata } from "./schema.field-metadata.js";
import { SecretInputSchema } from "./zod-schema.secret-input.js";
import { configUiMetadata, sensitive } from "./zod-schema.sensitive.js";

const DatabaseFamilyEngineSchema = z.enum(["sqlite", "postgres"]).register(configUiMetadata, {
  label: "Family Database Engine",
  help: "Override database.engine for this family. Changing an engine requires database port --family and a restart; editing config does not migrate existing data. Mixed-engine backup/restore preserves each store's engine, and updates require candidate family support.",
});

const DatabaseFamilySchema = z.strictObject({ engine: DatabaseFamilyEngineSchema }).optional();

const PostgresConnectionSchema = SecretInputSchema.refine(
  (value) => typeof value === "string" || value.source !== "store",
  "PostgreSQL bootstrap connection cannot use a store-backed SecretRef; use an env, file or exec SecretRef.",
);

const postgresSchemaPrefixRules =
  "Use 1–27 lowercase letters, digits, or underscores, starting with a letter or underscore. The prefix pg and prefixes starting with pg_ generate reserved PostgreSQL schema names.";

export const DatabaseConfigSchema = z
  .strictObject({
    engine: z.enum(["sqlite", "postgres"]).optional().register(configUiMetadata, {
      label: "Database Engine",
      help: "Default store engine (default: sqlite). PostgreSQL supports state, agent, workboard, logbook, and team-reports unless database.families overrides them; safety stores stay local SQLite. Changing an engine does not migrate existing data.",
    }),
    families: z
      .strictObject({
        state: DatabaseFamilySchema,
        agent: DatabaseFamilySchema,
        workboard: DatabaseFamilySchema,
        logbook: DatabaseFamilySchema,
        "team-reports": DatabaseFamilySchema,
      })
      .optional()
      .register(configUiMetadata, {
        label: "Family Database Engines",
        help: "Optional engine overrides for state, agent, workboard, logbook, and team-reports. Each override requires engine. State and agent families may use different engines; local safety journals are not configurable. All PostgreSQL families share database.postgres.",
      }),
    postgres: z
      .strictObject({
        connection: PostgresConnectionSchema.optional()
          .register(sensitive)
          .register(configUiMetadata, {
            label: "PostgreSQL Connection",
            help: "PostgreSQL DSN, required when any effective family engine is postgres. Handles all work by default. When readConnection is set, writes and their transactions stay on this connection. Supports env, file, and exec SecretRefs and TLS connections; see the PostgreSQL operator guide for setup and qualification limits. Store-backed refs cannot bootstrap the database. The host resolves it once for database workers. Connection failures never fall back to SQLite.",
          }),
        readConnection: PostgresConnectionSchema.optional()
          .register(sensitive)
          .register(configUiMetadata, {
            label: "PostgreSQL Read Connection",
            help: "Optional PostgreSQL DSN for all read-only work. Accepts the same env, file, and exec SecretRefs as connection. When configured, reads never fall back to the writer.",
          }),
        readMaxLagMs: z.number().int().positive().optional().register(configUiMetadata, {
          label: "PostgreSQL Maximum Reader Lag (ms)",
          help: "Maximum reported replica lag in milliseconds (default: 5000). Reads above this bound fail without switching to the writer.",
        }),
        readTimeoutMs: z.number().int().positive().optional().register(configUiMetadata, {
          label: "PostgreSQL Reader Timeout (ms)",
          help: "Reader timeout in milliseconds (default: 1500). A timeout fails the read without retrying on the writer.",
        }),
        schemaPrefix: z
          .string()
          .regex(/^(?!pg(?:_|$))[a-z_][a-z0-9_]{0,26}$/, postgresSchemaPrefixRules)
          .optional()
          .register(configUiMetadata, {
            label: "PostgreSQL Schema Prefix",
            help: `Prefix for new PostgreSQL store schemas (default: openclaw). ${postgresSchemaPrefixRules} Existing anchors retain their schema.`,
          }),
        recoveryCaptures: z.enum(["portable", "server"]).optional().register(configUiMetadata, {
          label: "PostgreSQL Recovery Captures",
          help: "Where update and Doctor rollback captures keep PostgreSQL rows (default: portable). portable writes a local SQLite export image. server keeps the rows in a restore_ schema on the same database and writes only the anchor and manifest locally; it saves local disk and export time but does not survive loss of the server. User backups stay portable.",
        }),
        recoveryCaptureRetention: z
          .strictObject({
            maxEntries: z.number().int().min(2).optional(),
            maxAgeDays: z.number().int().positive().optional(),
          })
          .optional()
          .register(configUiMetadata, {
            label: "PostgreSQL Recovery Capture Retention",
            help: "Limits for Doctor's server recovery captures (default: keep all). After verifying a new capture, Doctor removes older verified captures beyond maxEntries (2 or more, counting protected copies) or maxAgeDays and drops their restore_ schemas. The first verified copy of each store in the current Doctor run and its newest copy are protected from both limits. Unverifiable captures are preserved and excluded from counting. Run standalone openclaw doctor --fix to finish staged or marked retirements, even without a migration. Copies not yet staged are reconsidered at the next standalone Doctor capture of that store. Loss of maintenance ownership or a changed anchor stops cleanup. Live schemas, update captures and portable copies are not affected.",
          }),
        ownership: z
          .enum(["state-directory", "installation"])
          .optional()
          .register(configUiMetadata, {
            label: "PostgreSQL Gateway Ownership",
            help: "Scope of Gateway state ownership (default: state-directory, a local lock file). installation also holds a PostgreSQL session advisory lock keyed by the database and schema prefix, so a second Gateway or maintenance owner for the same installation is refused on any host, and losing that session stops the Gateway. Requires every configurable family to use postgres. Store anchors and other local files are unchanged; see the PostgreSQL operator guide.",
          }),
      })
      .optional()
      .register(configUiMetadata, {
        label: "PostgreSQL",
        help: "PostgreSQL connection and schema naming. PostgreSQL 16–18 are qualified; other admitted majors remain experimental pending conformance. Back up each store schema together with its local SQLite anchor. See the PostgreSQL operator guide for deployment qualification limits.",
      }),
  })
  .superRefine((database, ctx) => {
    if (database.postgres?.ownership !== "installation") {
      return;
    }
    const families = Object.values(database.families ?? {});
    if (
      database.engine !== "postgres" ||
      families.some((family) => family?.engine !== "postgres")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["postgres", "ownership"],
        message:
          'database.postgres.ownership "installation" requires database.engine postgres and no family overrides to sqlite.',
      });
    }
  })
  .optional()
  .register(configUiMetadata, {
    label: "Database",
    help: "Database engine selection. SQLite is the default; PostgreSQL is a supported alternative for the five configurable families. Doctor reports configured and observed engines and warns about mismatches, missing capabilities, or unavailable stores. See the PostgreSQL operator guide for platform and upgrade qualification limits.",
  });

export const { labels: DATABASE_FIELD_LABELS, help: DATABASE_FIELD_HELP } =
  projectConfigFieldMetadata(DatabaseConfigSchema, "database");
