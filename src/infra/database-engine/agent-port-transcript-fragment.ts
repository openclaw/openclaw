import {
  TRANSCRIPT_V2_POSTGRES_FRAGMENT,
  TRANSCRIPT_V2_POSTGRES_KEYS_SQL,
  TRANSCRIPT_V2_POSTGRES_TABLES_SQL,
  TRANSCRIPT_V2_SQLITE_SQL,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import type { PortDescriptor } from "./port-types.js";
import type { PostgresCatalogFact } from "./postgres-catalog.js";

const sessionReference = (column: string, onDelete: "CASCADE" | "NO ACTION") => ({
  columns: [column],
  target: "session_windows",
  targetColumns: ["session_id"],
  onUpdate: "NO ACTION",
  onDelete,
  deferrable: false,
  deferred: false,
});

const layouts = [
  {
    name: "transcript_v2_heads",
    columns: { session_id: "text" },
    optional: [],
    pk: ["session_id"],
    references: [sessionReference("session_id", "CASCADE")],
    indexes: 1,
    checks: 0,
  },
  {
    name: "transcript_v2_ranges",
    columns: {
      session_id: "text",
      first_seq: "bigint",
      end_seq: "bigint",
      owner_id: "text",
      first_active: "bigint",
      last_active: "bigint",
    },
    optional: ["first_active", "last_active"],
    pk: ["session_id", "first_seq"],
    references: [
      sessionReference("session_id", "CASCADE"),
      sessionReference("owner_id", "NO ACTION"),
    ],
    indexes: 2,
    checks: 3,
  },
  {
    name: "transcript_v2_gaps",
    columns: { session_id: "text", first_seq: "bigint", end_seq: "bigint" },
    optional: [],
    pk: ["session_id", "first_seq"],
    references: [sessionReference("session_id", "CASCADE")],
    indexes: 1,
    checks: 2,
  },
] satisfies readonly {
  name: string;
  columns: Record<string, string>;
  optional: readonly string[];
  pk: readonly string[];
  references: readonly ReturnType<typeof sessionReference>[];
  indexes: number;
  checks: number;
}[];

export const agentTranscriptPortFragment: NonNullable<PortDescriptor["fragments"]>[number] = {
  id: TRANSCRIPT_V2_POSTGRES_FRAGMENT.id,
  dependencies: TRANSCRIPT_V2_POSTGRES_FRAGMENT.dependencies,
  sqlite: TRANSCRIPT_V2_SQLITE_SQL,
  preData: TRANSCRIPT_V2_POSTGRES_TABLES_SQL,
  postData: TRANSCRIPT_V2_POSTGRES_KEYS_SQL,
  tables: layouts.map(({ name, columns, pk }) => ({
    name,
    columns: Object.entries(columns).map(([column, type]) => ({ name: column, type })),
    pk,
    identities: [],
  })),
  expectedCatalog: layouts.flatMap((layout): PostgresCatalogFact[] => {
    const table = layout.name;
    const facts: PostgresCatalogFact[] = [
      { table, kind: "table", value: null },
      { table, kind: "primaryKey", value: layout.pk },
      { table, kind: "indexes", value: layout.indexes },
      { table, kind: "checks", value: layout.checks },
    ];
    return facts.concat(
      Object.entries(layout.columns).map(([name, type], index) => ({
        table,
        kind: "column" as const,
        value: {
          name,
          type,
          nullable: layout.optional.some((column) => column === name),
          identity: false,
          default: null,
          position: index + 1,
        },
      })),
      layout.references.map((value) => ({ table, kind: "foreignKey" as const, value })),
    );
  }),
};
