import { parseArgs } from "node:util";
import { discoverNativeE2eFiles } from "../../test/vitest/vitest.native-e2e-paths.mjs";

const { values } = parseArgs({
  options: { json: { type: "boolean" }, surface: { type: "string" } },
});
const surface = values.surface?.trim().toLowerCase();
const files = discoverNativeE2eFiles(process.cwd()).filter(
  ({ file }) => !surface || file.toLowerCase().includes(surface),
);
process.stdout.write(
  values.json
    ? JSON.stringify(files, null, 2) + "\n"
    : files.map(({ runner, file }) => runner + "\t" + file + "\n").join(""),
);
