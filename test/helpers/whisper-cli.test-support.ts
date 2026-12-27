import fs from "node:fs/promises";
import path from "node:path";

export async function writeWhisperFixture(
  dir: string,
  calls: string,
  text: string,
  {
    failOnce,
    stderr,
    includeInputName,
  }: { failOnce?: string; stderr?: string; includeInputName?: boolean } = {},
) {
  const command = path.join(dir, "whisper-cli");
  const program = path.join(dir, "fixture-cli.cjs");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await fs.writeFile(
    program,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
const fail = ${JSON.stringify(failOnce ?? "")};
fs.appendFileSync(${JSON.stringify(calls)}, "transcribed\\n");
if (fail && fs.existsSync(fail)) { fs.unlinkSync(fail); process.exit(1); }
if (fs.readFileSync(args.at(-1)).length < 100) process.exit(2);
process.stderr.write(${JSON.stringify(stderr ?? "")});
const suffix = ${Boolean(includeInputName)} ? " " + require("node:path").basename(args.at(-1)) : "";
fs.writeFileSync(args[args.indexOf("-of") + 1] + ".txt", ${JSON.stringify(text)} + suffix);
`,
  );
  // Model interpreters that resolve their entry point lexically before opening it.
  const load = 'require(require("node:path").resolve(process.argv[1]))';
  await fs.writeFile(
    command,
    `#!/bin/sh\nexec ${quote(process.execPath)} -e ${quote(load)} "\${0%/*}/fixture-cli.cjs" "$@"\n`,
    { mode: 0o700 },
  );
  return command;
}
