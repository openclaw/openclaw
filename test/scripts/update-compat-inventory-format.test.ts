import { expect, it } from "vitest";
import { formatUpdateCompatibilityInventory } from "../../scripts/update-compat-inventory.mts";
import { previousReleaseInventory } from "./update-compat-chunks.test-support.js";

it("keeps each shipped chunk on one line without losing compatibility data", () => {
  const text = formatUpdateCompatibilityInventory(previousReleaseInventory);
  expect(JSON.parse(text)).toEqual(previousReleaseInventory);
  const chunks = previousReleaseInventory.releases.flatMap((release) => release.chunks);
  expect(
    text
      .split("\n")
      .filter((line) => line.startsWith("        {"))
      .map((line) => JSON.parse(line.replace(/,$/, ""))),
  ).toEqual(chunks);
});

it("omits absent schema versions for legacy releases", () => {
  const legacy = { ...previousReleaseInventory.releases[0]!, schemaVersions: undefined };
  const text = formatUpdateCompatibilityInventory({ schemaVersion: 1, releases: [legacy] });
  expect(JSON.parse(text).releases[0]).not.toHaveProperty("schemaVersions");
});
