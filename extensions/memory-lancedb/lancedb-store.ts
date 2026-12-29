import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type * as LanceDB from "@lancedb/lancedb";
import type * as Arrow from "apache-arrow";
import type { FileLockHandle } from "openclaw/plugin-sdk/file-lock";
import { acquireMemoryTableUsage, withExclusiveMemoryTable } from "./lancedb-custody.js";
import { loadLanceDbModule } from "./lancedb-runtime.js";
import {
  hasAgentScopeColumn,
  legacyMemorySchemaError,
  memoryAgentPredicate,
  MEMORY_QUERY_COLUMNS,
  MEMORY_TABLE_NAME,
  quoteLanceSqlString,
  type MemoryQueryColumn,
  type MemoryQueryFilter,
} from "./lancedb-schema.js";
import type { MemoryCategory } from "./memory-policy-data.js";

const { Field, FixedSizeList, Float32, Float64, Schema, Utf8, makeBuilder, Table }: typeof Arrow =
  createRequire(import.meta.url)("apache-arrow");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MemoryEntry = {
  id: string;
  text: string;
  vector: number[];
  importance: number;
  category: MemoryCategory;
  createdAt: number;
};

type MemoryListEntry = Omit<MemoryEntry, "vector">;

type MemoryListOptions = {
  orderByCreatedAt?: boolean;
};

export type MemorySearchResult = {
  entry: MemoryEntry;
  score: number;
};

type MemoryReadGuard = {
  beforeRead?: () => void;
};

type MemoryQueryOptions = MemoryReadGuard & {
  columns: MemoryQueryColumn[];
  filter?: MemoryQueryFilter;
  limit?: number;
};

type StoredMemoryRow = MemoryEntry & {
  agentId: string;
};

function createMemoryTableSchema(vectorDim: number): Arrow.Schema {
  return new Schema([
    new Field("id", new Utf8(), true),
    new Field("text", new Utf8(), true),
    new Field("vector", new FixedSizeList(vectorDim, new Field("item", new Float32(), true)), true),
    new Field("importance", new Float64(), true),
    new Field("category", new Utf8(), true),
    new Field("createdAt", new Float64(), true),
    new Field("agentId", new Utf8(), true),
  ]);
}

function formatQueryFilter(filter: MemoryQueryFilter): string {
  const value =
    typeof filter.value === "string" ? quoteLanceSqlString(filter.value) : String(filter.value);
  return `${filter.column} ${filter.operator} ${value}`;
}

function scopedPredicate(agentId: string, filter?: MemoryQueryFilter): string {
  const scope = memoryAgentPredicate(agentId);
  return filter ? `(${scope}) AND (${formatQueryFilter(filter)})` : scope;
}

function toMemoryListEntry(row: Record<string, unknown>): MemoryListEntry {
  return {
    id: row.id as string,
    text: row.text as string,
    importance: row.importance as number,
    category: row.category as MemoryEntry["category"],
    createdAt: row.createdAt as number,
  };
}

export class MemoryDB {
  private db: LanceDB.Connection | null = null;
  private table: LanceDB.Table | null = null;
  private initPromise: Promise<void> | null = null;
  private usage: FileLockHandle | null = null;
  private closing: Promise<void> | null = null;
  private closed = false;
  private pending = new Set<Promise<unknown>>();

  constructor(
    private readonly dbPath: string,
    private readonly vectorDim: number,
    private readonly storageOptions?: Record<string, string>,
  ) {}

  start(): void {
    if (this.closing) {
      throw new Error("Memory database is still closing");
    }
    this.closed = false;
  }

  private async runOperation<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new Error("Memory database is closed; restart the memory service before using it.");
    }
    const operation = run();
    this.pending.add(operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(operation);
    }
  }

  private useTable<T>(run: (table: LanceDB.Table) => Promise<T>): Promise<T> {
    return this.runOperation(async () => {
      await this.ensureInitialized();
      return await run(this.table!);
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.table) {
      await this.table.checkoutLatest();
      return;
    }
    if (this.initPromise) {
      return await this.initPromise;
    }

    this.initPromise = this.doInitialize().catch((error: unknown) => {
      this.initPromise = null;
      throw error;
    });
    return await this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    const usage = await acquireMemoryTableUsage(this.dbPath);
    let db: LanceDB.Connection | null = null;
    let table: LanceDB.Table | null = null;
    try {
      const lancedb = await loadLanceDbModule();
      db = await lancedb.connect(this.dbPath, { storageOptions: this.storageOptions });
      const tables = await db.tableNames();
      table = tables.includes(MEMORY_TABLE_NAME)
        ? await db.openTable(MEMORY_TABLE_NAME)
        : await db.createEmptyTable(MEMORY_TABLE_NAME, createMemoryTableSchema(this.vectorDim), {
            existOk: true,
          });
      if (!hasAgentScopeColumn(await table.schema())) {
        throw legacyMemorySchemaError();
      }

      this.db = db;
      this.table = table;
      this.usage = usage;
    } catch (error) {
      table?.close();
      db?.close();
      await usage?.release();
      throw error;
    }
  }

  private buildRow(storedEntry: StoredMemoryRow): Arrow.Table {
    const schema = createMemoryTableSchema(this.vectorDim);
    const columns: Record<string, Arrow.Data> = {};
    for (const field of schema.fields) {
      // SAFETY: createMemoryTableSchema enumerates exactly the StoredMemoryRow keys.
      const value = storedEntry[field.name as keyof StoredMemoryRow];
      const builder = makeBuilder({ type: field.type });
      if (value == null) {
        builder.setValid(0, false);
      } else {
        builder.append(value);
        if (field.name === "vector") {
          for (
            let index = 0;
            index < Math.min(storedEntry.vector.length, this.vectorDim);
            index++
          ) {
            if (storedEntry.vector[index] === null) {
              builder.children[0]!.setValid(index, false);
            }
          }
        }
      }
      columns[field.name] = builder.finish().toVector().data[0]!;
    }
    return new Table(schema, columns);
  }

  async store(agentId: string, entry: Omit<MemoryEntry, "id" | "createdAt">): Promise<MemoryEntry> {
    return await this.useTable(async (table) => {
      const fullEntry: MemoryEntry = {
        ...entry,
        id: randomUUID(),
        createdAt: Date.now(),
      };
      await table.add(this.buildRow({ ...fullEntry, agentId }));
      return fullEntry;
    });
  }

  /** Rewrites one stored memory in a single commit. Returns false, changing nothing, if it is gone. */
  async replace(
    agentId: string,
    id: string,
    entry: Omit<MemoryEntry, "id" | "createdAt">,
  ): Promise<boolean> {
    return await this.useTable(async (table) => {
      const result = await table
        .mergeInsert(["id", "agentId"])
        .whenMatchedUpdateAll()
        .execute(this.buildRow({ ...entry, id, createdAt: Date.now(), agentId }));
      return result.numUpdatedRows > 0;
    });
  }

  async search(
    agentId: string,
    vector: number[],
    limit = 5,
    minScore = 0.5,
    options?: Pick<LanceDB.QueryExecutionOptions, "timeoutMs"> & MemoryReadGuard,
  ): Promise<MemorySearchResult[]> {
    const deadlineAtMs =
      options?.timeoutMs === undefined ? undefined : performance.now() + options.timeoutMs;
    const results = await this.useTable((table) => {
      options?.beforeRead?.();
      const timeoutMs =
        deadlineAtMs === undefined
          ? undefined
          : Math.max(0, Math.floor(deadlineAtMs - performance.now()));
      if (timeoutMs === 0) {
        throw new Error("Query timeout");
      }
      return table
        .vectorSearch(vector)
        .where(memoryAgentPredicate(agentId))
        .limit(limit)
        .toArray(timeoutMs === undefined ? undefined : { timeoutMs });
    });

    const mapped = results.map((row) => {
      const distance = row["_distance"] ?? 0;
      const score = 1 / (1 + distance);
      return {
        entry: {
          id: row.id as string,
          text: row.text as string,
          vector: row.vector as number[],
          importance: row.importance as number,
          category: row.category as MemoryEntry["category"],
          createdAt: row.createdAt as number,
        },
        score,
      };
    });

    return mapped.filter((result) => result.score >= minScore);
  }

  async list(
    agentId: string,
    limit?: number,
    options: MemoryListOptions = {},
  ): Promise<MemoryListEntry[]> {
    const rows = await this.query(agentId, {
      columns: [...MEMORY_QUERY_COLUMNS],
      limit: options.orderByCreatedAt ? undefined : limit,
    });
    const entries = rows.map(toMemoryListEntry);
    if (options.orderByCreatedAt) {
      entries.sort((a, b) => b.createdAt - a.createdAt);
    }

    return limit === undefined ? entries : entries.slice(0, limit);
  }

  async find(agentId: string, id: string): Promise<MemoryListEntry | undefined> {
    const [row] = await this.query(agentId, {
      columns: [...MEMORY_QUERY_COLUMNS],
      filter: { column: "id", operator: "=", value: id },
      limit: 1,
    });
    return row && toMemoryListEntry(row);
  }

  async query(agentId: string, options: MemoryQueryOptions): Promise<Record<string, unknown>[]> {
    return await this.useTable(async (table) => {
      options.beforeRead?.();
      let query = table
        .query()
        .where(scopedPredicate(agentId, options.filter))
        .select(options.columns);
      if (options.limit !== undefined) {
        query = query.limit(options.limit);
      }
      return (await query.toArray()) as Record<string, unknown>[];
    });
  }

  async delete(agentId: string, id: string): Promise<boolean> {
    if (!UUID_PATTERN.test(id)) {
      throw new Error(`Invalid memory ID format: ${id}`);
    }
    const predicate = scopedPredicate(agentId, { column: "id", operator: "=", value: id });
    const result = await this.useTable((table) => table.delete(predicate));
    return result.numDeletedRows > 0;
  }

  async optimize(assertCurrent: () => void = () => {}): Promise<{
    before: { rows: number; fragments: number };
    after: { rows: number; fragments: number };
  }> {
    return await this.runOperation(() =>
      withExclusiveMemoryTable(this.dbPath, async () => {
        const lancedb = await loadLanceDbModule();
        const connection = await lancedb.connect(this.dbPath, {
          storageOptions: this.storageOptions,
        });
        let table: LanceDB.Table | null = null;
        try {
          assertCurrent();
          if (!(await connection.tableNames()).includes(MEMORY_TABLE_NAME)) {
            return { before: { rows: 0, fragments: 0 }, after: { rows: 0, fragments: 0 } };
          }
          table = await connection.openTable(MEMORY_TABLE_NAME);
          const before = await table.stats();
          assertCurrent();
          await table.optimize({ cleanupOlderThan: new Date(0), deleteUnverified: false });
          const after = await table.stats();
          if (after.numRows !== before.numRows) {
            throw new Error(
              `Memory row count changed during optimization: ${before.numRows} -> ${after.numRows}`,
            );
          }
          return {
            before: { rows: before.numRows, fragments: before.fragmentStats.numFragments },
            after: { rows: after.numRows, fragments: after.fragmentStats.numFragments },
          };
        } finally {
          table?.close();
          connection.close();
        }
      }),
    );
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      await Promise.allSettled(this.pending);
      this.table?.close();
      this.db?.close();
      this.table = null;
      this.db = null;
      this.initPromise = null;
      await this.usage?.release();
      this.usage = null;
    })().finally(() => {
      this.closing = null;
    });
    return this.closing;
  }
}
