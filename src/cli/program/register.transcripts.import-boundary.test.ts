import { expect, it } from "vitest";
import { findSourceImportBackedges } from "../../../test/helpers/source-import-closure.js";

it("registers transcript commands without loading the meeting archive or capture runtime", () => {
  expect(
    findSourceImportBackedges("src/cli/program/register.transcripts.ts", [
      "src/transcripts/store.ts",
      "src/transcripts/store-artifacts.ts",
      "src/transcripts/capture.ts",
    ]),
  ).toEqual([]);
});
