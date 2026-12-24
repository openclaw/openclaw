import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buildCommandPayloadArgvCandidates,
  detectCarriedShellBuiltinArgv,
  detectCommandCarrierArgv,
  detectInlineEvalArgv,
  detectInlineEvalInSegments,
  detectOpaqueInterpreterProgram,
  detectShellWrapperThroughCarrierArgv,
} from "./risks.js";

const sudoFlags = ["-EH", "-i", "-s", "-k", "--reset-timestamp", "--shell"];

function expectInlineEval(argv: string[], flag = "-c") {
  expect(detectInlineEvalArgv(argv)?.flag).toBe(flag);
}

function expectNoInlineEval(argv: string[]) {
  expect(detectInlineEvalArgv(argv)).toBeNull();
}

function expectPayloads(argv: string[], expected: string[][]) {
  expect(buildCommandPayloadArgvCandidates(argv)).toEqual(expected);
}

function expectShellCarrier(argv: string[], expected: string | null) {
  expect(
    detectShellWrapperThroughCarrierArgv(argv, (args, startIndex) => args[startIndex] === "-lc"),
  ).toBe(expected);
}

describe("command-analysis risks", () => {
  it("checks unquoted positional words when Zsh glob substitution is active", () => {
    const forward = (slot: string, ...options: string[]) => [
      "zsh",
      "-f",
      "-o",
      "GLOB_SUBST",
      ...options,
      "-c",
      slot,
      "./python<1-9>",
      "-c",
      "pass",
    ];
    expectInlineEval(forward('$0 "$@"'), "$0");
    expectNoInlineEval(forward('"$0" "$@"'));
    expectNoInlineEval(forward('$0 "$@"', "+o", "GLOB_SUBST"));
    expectInlineEval(["zsh", "-f", "-oglobsubst", "-c", '"$0" $1', "echo", "<1-9>"], "$1");
    for (const slot of ["$1", "$@", "$*"]) {
      const args = ["zsh", "-f", "-o", "GLOB_SUBST", "-c", '"$0" ' + slot, "/bin/echo"];
      expectNoInlineEval([...args, "blue"]);
      expectNoInlineEval([...args, "./foo-bar_12.txt"]);
      expectInlineEval([...args, "other<1-9>"], slot);
    }
  });

  it("checks unquoted positional arguments for enabled Bash extended patterns", () => {
    const forward = (slot: string, ...flags: string[]) => [
      "bash",
      ...flags,
      "-c",
      '"$0" ' + slot,
      "python3",
      "@(-c)",
      "pass",
    ];
    for (const slot of ["$@", "$*", "$1"]) {
      expectInlineEval(forward(slot, "-O", "extglob"), slot);
      expectNoInlineEval(forward(slot, "-O", "extglob", "+O", "extglob"));
      expectNoInlineEval(forward('"' + slot + '"', "-O", "extglob"));
    }
  });

  it.each(["@", "*", "1"])(
    "requires inspection when repeated $%s exceeds the source budget",
    (slot) => {
      const command = (count: number) => [
        "sh",
        "-c",
        '"$0" ' +
          Array(count)
            .fill('"$' + slot + '"')
            .join(" "),
        "echo",
        "x".repeat(1024),
      ];
      expectNoInlineEval(command(1));
      expectInlineEval(command(129), "$" + slot);
    },
  );

  it("shares the inspection budget across forwarded shells", () => {
    const shell = ["sh", "-c", '"$0" "$@"'];
    const ordinary = ["echo", "ok"];
    expectNoInlineEval([...shell, ...shell, ...ordinary]);
    expectNoInlineEval([...shell, "sh", "-c", "echo ok"]);
    expectInlineEval([...shell, "sh", "-c", "python3 -c pass"]);
    const nested = Array.from({ length: 6 }, () => [...shell]).flat();
    expect(detectInlineEvalArgv([...nested, ...ordinary])).not.toBeNull();
    const words = ["echo", "x".repeat(66 * 1024)];
    expectNoInlineEval([...shell, ...words]);
    expect(detectInlineEvalArgv([...shell, ...shell, ...words])).not.toBeNull();
  });

  it("detects inline eval through transparent carriers", () => {
    const find = ["find", ".", "-exec", "id", "{}", ";"];
    const trampoline = ["sh", "-lc", '$0 "$@"', "find", "."];
    expectInlineEval(["python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "-u", "root", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "-uroot", "python3", "-c", "print(1)"]);
    for (const flag of sudoFlags) {
      expectInlineEval(["sudo", flag, "python3", "-c", "print(1)"]);
    }
    expectInlineEval(["sudo", "--command-timeout=1", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "--chroot=/", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "PYTHONPATH=/tmp", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "-u", "root", "PYTHONPATH=/tmp", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "--", "PYTHONPATH=/tmp", "python3", "-c", "print(1)"]);
    expectInlineEval(["sudo", "-Eu", "root", "python3", "-c", "print(1)"]);
    expectInlineEval(["doas", "-uroot", "python3", "-c", "print(1)"]);
    expectInlineEval(["env", "sudo", "python3", "-c", "print(1)"]);
    expectInlineEval(["env", "env", "env", "env", "env", "env", "python3", "-c", "print(1)"]);
    expectInlineEval(["env", "-iSpython3 -c 'print(1)'"]);
    expectInlineEval(["env", "-iS", "python3 -c 'print(1)'"]);
    expectInlineEval(["env", "-S", "python3 -c", "print(1)"]);
    expectInlineEval(["env", "-iSpython3 -c", "print(1)"]);
    expectInlineEval(["env", "-P", "/usr/bin", "python3", "-c", "print(1)"]);
    expectInlineEval(["exec", "python3", "-c", "print(1)"]);
    expectInlineEval(["exec", "-a", "py", "python3", "-c", "print(1)"]);
    expectInlineEval(["bash", "-c", 'exec "$0" "$@"', "-a", "py", "python3", "-c", "pass"]);
    expectNoInlineEval(["bash", "-c", 'exec -- "$0" "$@"', "--", "python3", "-c", "pass"]);
    expectInlineEval(["command", "node", "--eval", "1"], "--eval");
    expectInlineEval(["command", "bash", "-c", "python3 -c pass"]);
    expect(detectInlineEvalArgv(["command", "bash", "-c", "true"])).toBeNull();
    expectInlineEval(["env", "-S", 'python3 -c "print(1)"']);
    expectInlineEval(["sh", "-lc", '$0 "$@"', ...find], "-exec");
    expectInlineEval(["sh", "-c", '$0 "$@"', "", ...find], "-exec");
    expectNoInlineEval(["sh", "-c", '"$0" "$@"', "", ...find]);
    expectInlineEval(["bash", "-c", 'exec -- "$0" "$@"', "xargs", "sh", "-c", "id"], "<command>");
    expectInlineEval(["env", ...trampoline, "-okdir", "id", "{}", ";"], "-okdir");
    expectInlineEval(["sudo", "sh", "-lc", '$0 "$@"', ...find], "-exec");
    expectInlineEval(["command", ...trampoline, "-execdir", "id", "{}", ";"], "-execdir");
    expectInlineEval(["sh", "-lc", '$0 "$1" "$2"', ...find], "-exec");
    expectNoInlineEval(["python3", "script.py"]);
  });

  it("keeps carrier inline eval detection command-boundary aware", () => {
    expectNoInlineEval(["command", "echo", "python3", "-c", "print(1)"]);
    expectNoInlineEval(["sudo", "echo", "python3", "-c", "print(1)"]);
    expectNoInlineEval(["sudo", "FOO=bar", "echo", "python3", "-c", "print(1)"]);
    expectNoInlineEval(["env", "-S", 'echo python3 -c "print(1)"']);
    expectNoInlineEval(["command", "-v", "python3", "-c", "print(1)"]);
    expectNoInlineEval(["sh", "-lc", '$0 "$@"', "find", ".", "-name", "*.ts"]);
    expectNoInlineEval(["sh", "-lc", 'echo "$0"; "$@"', "find", ".", "-exec"]);
    expectNoInlineEval(["sh", "-lc", '$0 "$1"', "find", ".", "-exec", "id", "{}", ";"]);
    expectNoInlineEval(["sh", "-lc", '$0 "$*"', "find", ".", "-exec", "id", "{}", ";"]);
    expectInlineEval(["sh", "-c", '"$0" $*', "python3", "-c", "pass"], "-c");
    expectInlineEval(["sh", "-c", '"$0" $*', "python3", "-c pass"], "-c");
  });

  it.each([
    { argv: ["find", ".", "-exec", "rm", "{}", ";"], command: "find", flag: "-exec" },
    { argv: ["xargs", "-I{}", "sh", "-c", "id"], command: "xargs" },
    { argv: ["runuser", "-u", "root", "python3", "-c", "print(1)"], command: "runuser" },
    { argv: ["env", "-S", "sh -c id"], command: "env", flag: "-S" },
    { argv: ["env", "-Ssh -c id"], command: "env", flag: "-S" },
    { argv: ["env", "-iS", "sh -c id"], command: "env", flag: "-S" },
    { argv: ["env", "-is", "sh -c id"], command: "env", flag: "-s" },
    { argv: ["env", "--split-string=sh -c id"], command: "env", flag: "--split-string" },
  ])("detects command carrier $argv", ({ argv, command, flag }) => {
    expect(detectCommandCarrierArgv(argv)).toEqual([flag ? { command, flag } : { command }]);
  });

  it("detects shell wrappers carried through prefix commands", () => {
    expectShellCarrier(["sudo", "bash", "-lc", "id"], "sudo");
    expectShellCarrier(["sudo", "-uroot", "bash", "-lc", "id"], "sudo");
    expectShellCarrier(["sudo", "-EH", "bash", "-lc", "id"], "sudo");
    expectShellCarrier(["exec", "bash", "-lc", "id"], "exec");
    expectShellCarrier(["sudo", "echo", "bash", "-lc", "id"], null);
  });

  it.each([
    { argv: ["builtin", "eval", "echo hi"], expected: { kind: "eval" } },
    { argv: ["command", "source", "./env.sh"], expected: { kind: "source", command: "source" } },
    { argv: ["exec", "eval", "echo hi"], expected: { kind: "eval" } },
    { argv: ["exec", "source", "./env.sh"], expected: { kind: "source", command: "source" } },
    { argv: ["command", "echo", "eval"], expected: null },
  ])("detects carried shell builtin $argv", ({ argv, expected }) => {
    expect(detectCarriedShellBuiltinArgv(argv)).toEqual(expected);
  });

  it("builds executable payload candidates through carriers and shell wrappers", () => {
    const allowOnce = [
      ["bash", "-lc", "/approve req allow-once"],
      ["/approve", "req", "allow-once"],
    ];
    const deny = [
      ["bash", "-lc", "/approve abc deny"],
      ["/approve", "abc", "deny"],
    ];
    expectPayloads(["FOO=1", "sudo", "-E", "/approve", "abc"], [["/approve", "abc"]]);
    for (const flag of sudoFlags) {
      expectPayloads(["sudo", flag, "/approve", "abc"], [["/approve", "abc"]]);
    }
    expectPayloads(["sudo", "--command-timeout=1", "/approve", "abc"], [["/approve", "abc"]]);
    expectPayloads(["sudo", "OPENCLAW_ENV=1", "/approve", "abc"], [["/approve", "abc"]]);
    expectPayloads(["sudo", "--preserve-groups", "/approve", "abc"], [["/approve", "abc"]]);
    expectPayloads(["sudo", "-uroot", "bash", "-lc", "/approve req allow-once"], allowOnce);
    expectPayloads(["doas", "-uroot", "bash", "-lc", "/approve req allow-once"], allowOnce);
    expectPayloads(["env", "-S", "bash -lc '/approve abc deny'"], deny);
    expectPayloads(["env", "-S", "bash -lc", "/approve abc deny"], deny);
    expectPayloads(["env", "-iSbash -lc", "/approve abc deny"], deny);
    expectPayloads(["env", "-P", "/usr/bin", "/approve", "abc"], [["/approve", "abc"]]);
    expectPayloads(["exec", "-a", "openclaw", "/approve", "abc"], [["/approve", "abc"]]);
    expectPayloads(["command", "-v", "/approve"], [["command", "-v", "/approve"]]);
    const command = ["openclaw", "channels", "login", "--channel", "whatsapp"];
    expectPayloads(
      ["env", "env", "env", "env", "env", "env", ...command],
      [5, 4, 3, 2, 1, 0].map((count) => Array<string>(count).fill("env").concat(command)),
    );
  });

  it("checks both effective and original argv for segment inline eval", () => {
    const inlineArgv = ["sudo", "python3", "-c", "print(1)"];
    const scriptArgv = ["sudo", "python3", "script.py"];
    const executable = {
      kind: "executable",
      rawExecutable: "sudo",
      executableName: "sudo",
    } as const;
    for (const [argv, effectiveArgv] of [
      [scriptArgv, inlineArgv],
      [inlineArgv, scriptArgv],
    ] as const) {
      const hit = detectInlineEvalInSegments([
        {
          raw: argv.join(" "),
          argv,
          resolution: {
            kind: "command",
            execution: executable,
            policy: executable,
            effectiveArgv,
          },
        },
      ]);
      expect(hit?.normalizedExecutable).toBe("python3");
    }
  });
});

describe("opaque interpreter programs", () => {
  const segment = (raw: string, argv: readonly string[] = raw.split(" ")) => ({
    raw,
    argv: [...argv],
    resolution: null,
  });
  const opaque = (
    command: string,
    raws: ReadonlyArray<string | readonly [string, readonly string[]]>,
  ) =>
    detectOpaqueInterpreterProgram(
      command,
      raws.map((raw) => (typeof raw === "string" ? segment(raw) : segment(raw[0], raw[1]))),
    ).opaque;

  it("returns a fact with no refusal member", () => {
    expectTypeOf(detectOpaqueInterpreterProgram).returns.toEqualTypeOf<{ opaque: boolean }>();
  });

  it.each([
    ["cd /tmp && python3 a.py", ["cd /tmp", "python3 a.py"]],
    ["cat a.py | python3", ["cat a.py", "python3"]],
    ["echo start && node main.js", ["echo start", "node main.js"]],
    ["echo start && node-24 main.js", ["echo start", "node-24 main.js"]],
    ["echo start && node24.1.2 main.js", ["echo start", "node24.1.2 main.js"]],
    ['bash -c "node a.js"', ["node a.js"]],
    [
      `env bash -ceu "python3 a.py"`,
      [[`env bash -ceu "python3 a.py"`, ["env", "bash", "-ceu", "python3 a.py"]]],
    ],
  ] as const)("marks %s opaque", (command, raws) => {
    expect(opaque(command, raws)).toBe(true);
  });

  it.each([
    ["python3 a.py", ["python3 a.py"]],
    ["sudo python3.12 a.py", ["sudo python3.12 a.py"]],
    ["cd /tmp && python3 -c print(1)", ["cd /tmp", "python3 -c print(1)"]],
    ["cd /tmp && python3 -m pytest", ["cd /tmp", "python3 -m pytest"]],
    ["node --version && ls", ["node --version", "ls"]],
    ["cd /tmp && node -e 1", ["cd /tmp", "node -e 1"]],
    ["cd /tmp && ruby a.rb", ["cd /tmp", "ruby a.rb"]],
  ] as const)("keeps %s visible", (command, raws) => {
    expect(opaque(command, raws)).toBe(false);
  });
});
