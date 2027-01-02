import { afterEach, expect, it } from "vitest";
import {
  withDatabaseEngineSelection as withSelection,
  getDatabaseEngineInput as getInput,
  getDatabaseEngineSelection as getSelection,
  installDatabaseEngineSelection as install,
  type DatabaseEngineSelection as Selection,
} from "./context.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { createSqliteFamilyEngines } from "./selection-fixture.test-support.js";

const sqliteEngines: Selection["effectiveEngines"] = createSqliteFamilyEngines();
const postgres = { connection: "postgresql://localhost/synthetic", schemaPrefix: "test" };
const selection = (
  family?: keyof Selection["effectiveEngines"],
  input: NonNullable<Selection["postgres"]> = postgres,
): Selection => ({
  effectiveEngines: { ...sqliteEngines, ...(family ? { [family]: "postgres" } : {}) },
  ...(family ? { postgres: input } : {}),
});
afterEach(resetDatabaseEngineSelectionForTest);

it("installs reader settings by value and requires restart to change them", () => {
  const reader = {
    connection: "postgresql://localhost/replica",
    connectionEnvKey: "READER_DSN",
    maxLagMs: 5000,
    timeoutMs: 1500,
  };
  install(selection("state", { ...postgres, reader }));
  expect(Object.isFrozen(getInput("state")?.reader)).toBe(true);
  install(selection("state", { ...postgres, reader: { ...reader } }));
  for (const changed of [
    undefined,
    { ...reader, connection: "" },
    { ...reader, connectionEnvKey: "OTHER_DSN" },
    { ...reader, maxLagMs: 100 },
    { ...reader, timeoutMs: 100 },
  ]) {
    expect(() => install(selection("state", { ...postgres, reader: changed }))).toThrow(
      /selection conflicts/,
    );
  }
});

it("preserves read-only selection through async context and rejects a process mode change", async () => {
  const reader = { ...selection("state"), postgres: { ...postgres, readOnly: true as const } };
  install(reader);
  await Promise.resolve();
  expect(getInput("state")?.readOnly).toBe(true);
  expect(() => install(selection("state"))).toThrow(/selection conflicts/);
  await withSelection(selection("state"), async () => {
    await Promise.resolve();
    expect(getInput("state")?.readOnly).toBeUndefined();
  });
  expect(getInput("state")?.readOnly).toBe(true);
});

it.each([undefined, "state"] as const)(
  "publishes an immutable, idempotent selection: %s",
  async (family) => {
    const readLater = () => Promise.resolve().then(getSelection);
    expect(getSelection()).toBeUndefined();
    const pending = readLater();
    install(selection(family));
    const selected = getSelection();
    expect(selected).toEqual(selection(family));
    expect(await pending).toBe(selected);
    expect(await readLater()).toBe(selected);
    expect([getInput("state"), getInput("agent"), getInput("workboard")]).toEqual([
      family ? postgres : undefined,
      undefined,
      undefined,
    ]);
    expect([selected, selected?.effectiveEngines, selected?.postgres].map(Object.isFrozen)).toEqual(
      [true, true, true],
    );
    install(selection(family, { ...postgres }));
    expect(getSelection()).toBe(selected);
  },
);

it.each([
  [selection(), selection("workboard")],
  [
    selection("state"),
    selection("state", { ...postgres, connection: "postgresql://localhost/other" }),
  ],
  [selection("state"), selection("state", { ...postgres, schemaPrefix: "other" })],
  [selection("state"), selection("workboard")],
])(
  "refuses replacing the installed engine, family, connection or namespace %#",
  (before, after) => {
    install(before);
    expect(() => install(after)).toThrow(/conflicts with the installed process selection.*restart/);
    expect(getSelection()).toBe(before);
  },
);

it("scopes the family map across awaits without replacing the boot selection", async () => {
  const boot = selection("state");
  install(boot);
  await withSelection(selection("agent"), async () => {
    await Promise.resolve();
    expect([getInput("state"), getInput("agent")]).toEqual([undefined, postgres]);
  });
  expect(getSelection()).toBe(boot);
  expect([getInput("state"), getInput("agent")]).toEqual([postgres, undefined]);
});
