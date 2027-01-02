import fs from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { buildSystemRunApprovalPlan } from "./invoke-system-run-plan.js";
import * as native from "./system-run-native-binary.test-helpers.js";

const DENIED_RUNTIME_APPROVAL = { ok: false, reason: "unsupported-command-shape" };
const MUTABLE_SCRIPT = "python ./mutable.py 'x&y'";
const posix = it.skipIf(process.platform === "win32");

beforeEach(() => {
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
});

function prepareShell(raw: string) {
  return buildSystemRunApprovalPlan({ command: ["/bin/sh", "-lc", raw], rawCommand: raw });
}

it.each([
  ["cmd.exe", "/d", "/c", "echo 'x&python mutable.py &echo '"],
  ["pwsh", "-NoProfile", "-Command", "Write-Output 'x&y'"],
  ["nu", "--commands", "echo 'x&y'"],
  ["bash", "-c", "echo 'x&y'"],
])("retains separator rejection outside node sh grammar: %j", async (...command) => {
  expect(await buildSystemRunApprovalPlan({ command })).toMatchObject(DENIED_RUNTIME_APPROVAL);
});

const callback = "http://127.0.0.1:9876/oauth2/callback?state=synthetic&code=synthetic";
const queryGlob = callback.replace("&", "\\&");
function shellBinding() {
  return { argvIndex: 0, path: fs.realpathSync("/bin/sh"), sha256: expect.any(String) };
}

posix(
  "preserves native arguments and binds possible file inputs and expansions",
  async ({ skip }) => {
    const binaryPath = native.resolveNativeBinaryFixturePath();
    if (native.canMutateNativeBinaryFixturePath(binaryPath)) {
      skip();
    }
    const input = binaryPath.endsWith("/ls") ? shellBinding() : undefined;
    for (const [executable, argument, mutableFileOperand] of [
      [binaryPath, "'" + callback + ";pipe|redirect<>$value`text`'", input],
      [binaryPath, `"${callback}"`, input],
      [binaryPath, queryGlob, shellBinding()],
      ["printf", `'${callback}'`, undefined],
    ] as const) {
      const command = `${executable} --auth-url ${argument}`;
      expect(await prepareShell(command), command).toMatchObject({
        ok: true,
        plan: { argv: ["/bin/sh", "-lc", command], mutableFileOperand },
      });
    }
  },
);

posix(
  "distinguishes literal query text from a native command's unquoted glob",
  async ({ skip }) => {
    const echo = ["/bin/echo", "/usr/bin/echo"].find(
      (file) => fs.existsSync(file) && !native.canMutateNativeBinaryFixturePath(file),
    );
    if (!echo) {
      skip();
    }
    for (const argument of [
      `'${callback}'`,
      `"${callback}"`,
      queryGlob.replace("?", "\\?"),
      queryGlob,
    ]) {
      const command = `${echo} --auth-url ${argument}`;
      expect(await prepareShell(command), command).toMatchObject({
        ok: true,
        plan: {
          argv: ["/bin/sh", "-lc", command],
          mutableFileOperand: argument === queryGlob ? shellBinding() : undefined,
        },
      });
    }
  },
);

it
  .skipIf(process.platform === "win32")
  .each([
    ...[
      ...["&", ";", "&&", "|", ">", "<"].map((operator) => `safe${operator}other`),
      "safe\nother 'x&y'",
      "safe # ignored&literal",
      ...["\u000b", "\u00a0"].map((space) => `safe${space}#; other`),
      ...["''", '""'].map((quote) => `${quote}#; other`),
      ...["$(other)", "`other`", "${VALUE}"].map((expansion) => `"${expansion}&literal"`),
      "$(other) 'x&y'",
      '"$(/usr/bin/printf ""; /bin/sh /tmp/payload.sh)"',
      String.raw`\";other`,
      String.raw`"safe\";literal";other`,
      "'unterminated&literal",
      "'x&y' trailing\\",
    ].map((argument) => `printf ${argument}`),
    "py\\\nthon ./mutable.py 'x&y'",
    "\"py\\\nthon\" ./mutable.py 'x&y'",
    "pyth?n ./mutable.py 'x&y'",
    "env pyth*n ./mutable.py 'x&y'",
    "pnpm exec pyth?n ./mutable.py 'x&y'",
    "pnpm exec sh -c 'python ./mutable.py \"x&y\"'",
    "pnpm exec --shell-mode 'python ./mutable.py \"x&y\"'",
    "npm --script-shell ./mutable-shell exec -- /usr/bin/printf 'x&y'",
    "pnpm exec npm --script-shell ./mutable-shell exec -- /usr/bin/printf 'x&y'",
    "env -u '' python ./mutable.py 'x&y'",
    `(${MUTABLE_SCRIPT})`,
    ...["X=x", "!", "coproc", "command", "exec"].map((prefix) => `${prefix} ${MUTABLE_SCRIPT}`),
    "builtin eval \"python ./mutable.py 'x&y'\"",
    "trap 'python ./mutable.py \"x&y\"' EXIT",
    "enable -f ./mutable.so 'x&y'",
    ...["-v", "-[v]"].flatMap((flag) => [
      `printf ${flag} 'a[$(python ./mutable.py "x&y")]' %s value`,
      `test ${flag} 'a[$(python ./mutable.py "x&y")]'`,
    ]),
    ...["let", "declare"].map((builtin) => `${builtin} 'a[$(python ./mutable.py "x&y")]=1'`),
    "busybox sh -c 'python ./mutable.py \"x&y\"'",
  ])("rejects unsafe shell syntax and mutable-interpreter carriers: %j", async (command) => {
  expect(await prepareShell(command)).toMatchObject(DENIED_RUNTIME_APPROVAL);
});
