import { expect, it } from "vitest";
import {
  recordPackEntryAlias,
  retainStoredPackEntryIds,
  storedPackEntryRow,
} from "./pack-entry-alias.js";

it("keeps saved pack entry IDs when a compiled file moves to another directory", () => {
  const rootDir = "/pack";
  const previous = ["one", "two"].map((name) => ({
    pluginId: `pack/${name}-bundle`,
    rootDir,
    source: `${rootDir}/dist/${name}-bundle.mjs`,
  }));
  const rows = ["one", "two"].map((name) =>
    recordPackEntryAlias(
      {
        pluginId: `pack/${name}`,
        rootDir,
        source: `${rootDir}/${name === "one" ? "build" : "dist"}/${name}-bundle.mjs`,
      },
      `pack/${name}-bundle`,
    ),
  );

  expect(retainStoredPackEntryIds(rows, previous).map(storedPackEntryRow)).toEqual([
    { ...previous[0], source: "/pack/build/one-bundle.mjs" },
    previous[1],
  ]);
});
