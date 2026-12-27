import { describe, expect, it } from "vitest";
import { generatePostgresRuntimeSource } from "../../scripts/lib/postgres-runtime-source.mts";
import { agentPostgresRuntime } from "../../src/state/postgres-schema.generated/agent-runtime.js";
import { statePostgresRuntime } from "../../src/state/postgres-schema.generated/runtime.js";

describe("PostgreSQL runtime constants", () => {
  it.each([
    ["state", statePostgresRuntime],
    ["agent", agentPostgresRuntime],
  ] as const)(
    "materializes the %s catalog only on the receiver that reads it",
    (_name, runtime) => {
      const first = Object.create(runtime) as typeof runtime;
      const second = Object.create(runtime) as typeof runtime;
      const descriptor = Object.getOwnPropertyDescriptor(runtime, "expectedCatalog");
      expect(descriptor).toHaveProperty("get", expect.any(Function));
      const facts = first.expectedCatalog;
      expect(Object.getOwnPropertyDescriptor(first, "expectedCatalog")).toEqual({
        value: facts,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      expect(Object.getOwnPropertyDescriptor(runtime, "expectedCatalog")).toEqual(descriptor);
      expect(Object.hasOwn(second, "expectedCatalog")).toBe(false);
      expect(first.expectedCatalog).toBe(facts);
      expect(second.expectedCatalog).toEqual(facts);
      facts[0]!.table = "changed";
      expect(second.expectedCatalog[0]!.table).not.toBe("changed");
    },
  );

  it.each(["statePostgresRuntime", "agentPostgresRuntime", "agentSearchPostgresRuntime"])(
    "preserves %s values and repeated-read identity",
    async (exportName) => {
      const fixture = {
        eagerSql: "CREATE TABLE sample (value text DEFAULT 'literal');\n",
        fragments: [{ id: "sample", tables: ["sample"], dependencies: [] }],
        expectedCatalog: [{ table: "sample", kind: "column", value: { nullable: false } }],
      };
      const source = generatePostgresRuntimeSource(exportName, fixture);
      const { [exportName]: runtime } = await import(
        `data:text/javascript,${encodeURIComponent(source)}`
      );

      const catalog = runtime.expectedCatalog;
      expect(runtime.expectedCatalog).toBe(catalog);
      expect(structuredClone(runtime)).toEqual(fixture);
    },
  );
});
