import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readCliStartupMetadata } from "./startup-metadata.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function writeMetadata(dir: string, marker: string): void {
  fs.writeFileSync(path.join(dir, "cli-startup-metadata.json"), JSON.stringify({ marker }));
}

describe("readCliStartupMetadata", () => {
  it.each([
    ["prefers metadata beside the bundled chunk", true, "direct"],
    ["falls back to metadata beside the bundled chunks directory", false, "parent"],
  ] as const)("%s", (_name, direct, marker) => {
    const parent = tempDirs.make("openclaw-cli-metadata-");
    const chunks = path.join(parent, "chunks");
    fs.mkdirSync(chunks);
    writeMetadata(parent, "parent");
    if (direct) {
      writeMetadata(chunks, "direct");
    }
    const moduleUrl = pathToFileURL(path.join(chunks, "root-help-metadata-abc123.js")).href;
    expect(readCliStartupMetadata(moduleUrl)).toEqual({ marker });
  });
});
