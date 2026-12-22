import { vi } from "vitest";

function createAgentScopedSchemaMock() {
  return vi.fn(async () => ({ fields: [{ name: "agentId" }] }));
}

export function createAgentScopedVectorQuery(limit: ReturnType<typeof vi.fn>) {
  const scopedQuery = { limit };
  return {
    ...scopedQuery,
    where: vi.fn(() => scopedQuery),
  };
}

export function createStandardMemoryTableHarness(
  options: {
    toArray?: ReturnType<typeof vi.fn>;
    limit?: ReturnType<typeof vi.fn>;
    vectorSearch?: ReturnType<typeof vi.fn>;
    query?: ReturnType<typeof vi.fn>;
    countRows?: ReturnType<typeof vi.fn>;
    add?: ReturnType<typeof vi.fn>;
    deleteRows?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const toArray = options.toArray ?? vi.fn(async () => []);
  const limit = options.limit ?? vi.fn(() => ({ toArray }));
  const vectorSearch = options.vectorSearch ?? vi.fn(() => createAgentScopedVectorQuery(limit));
  const countRows = options.countRows ?? vi.fn(async () => 0);
  const add = options.add ?? vi.fn(async () => undefined);
  const deleteRows = options.deleteRows ?? vi.fn(async () => undefined);
  const openTable = vi.fn(async () => ({
    close: vi.fn(),
    schema: createAgentScopedSchemaMock(),
    checkoutLatest: vi.fn(async () => undefined),
    vectorSearch,
    query: options.query,
    countRows,
    add,
    delete: deleteRows,
  }));
  const connect = vi.fn(async () => ({
    close: vi.fn(),
    tableNames: vi.fn(async () => ["memories"]),
    openTable,
  }));
  const module = { connect };
  return {
    add,
    limit,
    loadLanceDbModule: vi.fn(async () => module),
    module,
    vectorSearch,
  };
}
