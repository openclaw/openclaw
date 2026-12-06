import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  close: vi.fn<() => void>(),
  admit: vi.fn<() => void>(),
  schema: vi.fn<() => void>(),
}));
vi.mock("../infra/node-sqlite.js", () => ({
  openNodeSqliteDatabase: () => ({ isTransaction: true }),
}));
vi.mock("../infra/sqlite-schema-facts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sqlite-schema-facts.js")>()),
  admitSqliteSchema: vi.fn(),
}));
vi.mock("./openclaw-state-db-cache.js", () => ({
  openClawStateDatabaseCache: {
    closeOpenClawStateDatabaseHandle: () => {
      mocks.close();
      return [];
    },
  },
}));
vi.mock("./openclaw-state-db-schema-version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-state-db-schema-version.js")>()),
  assertSupportedStateSchemaVersion: mocks.schema,
}));

import { withOpenClawStateReadOnlyLocation } from "./openclaw-state-db-read-connection.js";

it("preserves the schema failure and both admission and reader cleanup failures", () => {
  const primary = new Error("schema failed");
  const admissionCleanup = new Error("schema admission cleanup failed");
  const cleanup = new Error("reader close failed");
  mocks.admit.mockImplementation(() => {
    throw admissionCleanup;
  });
  mocks.close.mockImplementation(() => {
    throw cleanup;
  });
  mocks.schema.mockImplementation(() => {
    throw primary;
  });
  let failure: unknown;
  try {
    withOpenClawStateReadOnlyLocation(
      () => {
        throw primary;
      },
      "/fixture/state.sqlite",
      "/fixture/private.sqlite",
      () => mocks.admit,
    );
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({ cause: primary, errors: [primary, admissionCleanup, cleanup] });
  expect(mocks.admit).toHaveBeenCalledOnce();
  expect(mocks.close).toHaveBeenCalledOnce();
});
