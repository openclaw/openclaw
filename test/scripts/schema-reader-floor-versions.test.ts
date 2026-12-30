import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readHeadFloorSides } from "../../scripts/check-schema-reader-floor.mts";
import { AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION } from "../../src/state/openclaw-schema-versions.js";

const versionFile = path.resolve("src/state/openclaw-schema-versions.ts");
const source = fs.readFileSync(versionFile, "utf8");

afterEach(() => vi.restoreAllMocks());

it("reads the agent version through its exported constant alias", async () => {
  const { agent } = await readHeadFloorSides();
  expect(agent.version).toBe(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
  expect(agent.agentReaderFloor?.(undefined, AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION)).toBe(
    AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  );
});

it("keeps reading a numeric version literal", async () => {
  const literal = source.replace(
    "OPENCLAW_AGENT_SCHEMA_VERSION = AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION;",
    "OPENCLAW_AGENT_SCHEMA_VERSION = 48;",
  );
  expect(literal).not.toBe(source);
  vi.spyOn(fs, "readFileSync").mockReturnValueOnce(literal);
  const { agent } = await readHeadFloorSides();
  expect(agent.version).toBe(48);
});

it("fails closed when a version alias cannot be resolved", async () => {
  const unresolved = source.replace(
    "OPENCLAW_AGENT_SCHEMA_VERSION = AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION;",
    "OPENCLAW_AGENT_SCHEMA_VERSION = MISSING_SCHEMA_VERSION;",
  );
  expect(unresolved).not.toBe(source);
  vi.spyOn(fs, "readFileSync").mockReturnValueOnce(unresolved);
  await expect(readHeadFloorSides()).rejects.toThrow(
    "Cannot resolve OPENCLAW_AGENT_SCHEMA_VERSION: MISSING_SCHEMA_VERSION",
  );
});
