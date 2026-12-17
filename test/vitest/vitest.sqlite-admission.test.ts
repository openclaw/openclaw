import { expect, it } from "vitest";
import { getSqliteRuntimeCapabilities } from "../../src/infra/bun-sqlite-library.js";

const capabilitiesAtCollection = getSqliteRuntimeCapabilities();

it("settles SQLite close admission before test collection", () => {
  expect(capabilitiesAtCollection.decided).toBe(true);
});
