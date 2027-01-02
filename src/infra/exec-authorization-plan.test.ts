import { expect, it } from "vitest";
import { analyzeArgvCommand } from "./exec-approvals-analysis.js";
import { planExecAuthorization, planShellAuthorization } from "./exec-authorization-plan.js";

const planFor = async (input: string | string[]) =>
  typeof input === "string"
    ? planShellAuthorization({ command: input })
    : planExecAuthorization({ analysis: await analyzeArgvCommand({ argv: input }) });
function direct(input: string | string[], argv: string[], reasons?: string[]) {
  return {
    input,
    candidate: {
      sourceSegment: { argv },
      transport: { kind: "direct" },
      trustMode: reasons ? "prompt-only" : "exact-command",
      ...(reasons && { reasons }),
    },
  };
}
const wrapper = (payload: string) => direct(`sh -c '${payload}'`, ["sh", "-c", payload]);

it("keeps heredocs ineligible for automatic authorization with complete inspection", async () => {
  const command = "printf input | cat - <<END\n$(printf hello)\nEND\nprintf >out '%s' done";
  expect(await planFor(command)).toMatchObject({
    ok: false,
    reason: "heredoc",
    inspection: [
      { argv: ["printf", "input"] },
      { argv: ["cat", "-"] },
      { argv: ["printf", "%s", "done"] },
      { argv: ["printf", "hello"] },
    ],
  });
});

it("inspects both commands when heredoc arguments precede a conditional", async () => {
  const command = "python3 -I - <<'END HERE' first 'two words' && echo ok\nprint(42)\nEND HERE";
  expect(await planFor(command)).toMatchObject({
    ok: false,
    reason: "heredoc",
    inspection: [{ argv: ["python3", "-I", "-", "first", "two words"] }, { argv: ["echo", "ok"] }],
  });
});

it.each([
  { command: "$(whoami) --help", reason: "dynamic-executable" },
  { command: "cat <<EOF\nhello\nEOF", reason: "heredoc" },
  { command: "cat <(echo ok)", reason: "process-substitution" },
  { command: "myfunc(){ echo pwn; }; myfunc", reason: "function-definition" },
])("rejects unanalyzable $reason", async ({ command, reason }) => {
  expect(await planFor(command)).toMatchObject({ ok: false, dialect: "posix-shell", reason });
});

it("keeps the positional shell invocation available for strict inspection without granting it", async () => {
  const command = "$0 $*";
  const shellArgv = ["bash", "+c", "--", command, "python3", "-c", "print(1)"];
  expect(await planShellAuthorization({ command, shellArgv })).toMatchObject({
    ok: false,
    inspection: [{ argv: shellArgv }],
    groups: [],
  });
});

it.each([
  direct('eval "$OPENCLAW_CMD"', ["eval", "$OPENCLAW_CMD"], ["eval"]),
  direct("FOO=$(id) bash -c 'echo ok'", ["bash", "-c", "echo ok"], ["command-substitution"]),
  direct(
    "BASH_ENV=/tmp/pwn bash -c 'echo ok'",
    ["bash", "-c", "echo ok"],
    ["shell-env-assignment"],
  ),
  direct(["/bin/sh", "-c", "git \\\nstatus"], ["/bin/sh", "-c", "git \\\nstatus"]),
  wrapper("git status && ./scripts/run.sh"),
  wrapper("if git diff --quiet; then git clean -fd; fi"),
  direct("bash -c '{ true; } && true'", ["bash", "-c", "{ true; } && true"]),
  direct("bash -c '(true; )'", ["bash", "-c", "(true; )"]),
  direct("bash -c 'time (printf ready; )'", ["bash", "-c", "time (printf ready; )"]),
  direct("bash -c 'for item in a; do true; done'", ["bash", "-c", "for item in a; do true; done"]),
  direct("bash -c 'if true; then true; fi | cat'", ["bash", "-c", "if true; then true; fi | cat"]),
  direct("bash -c 'case x in x|y) true ;; esac && true'", [
    "bash",
    "-c",
    "case x in x|y) true ;; esac && true",
  ]),
  direct("bash -c 'cat <(printf hello)'", ["bash", "-c", "cat <(printf hello)"]),
  direct('bash -c \'echo "$(printf "%s" omega)"\'', ["bash", "-c", 'echo "$(printf "%s" omega)"']),
  direct("bash -c 'echo $(printf alpha # (\n)'", ["bash", "-c", "echo $(printf alpha # (\n)"]),
  direct("bash -c 'echo $(printf omega;# (\n)'", ["bash", "-c", "echo $(printf omega;# (\n)"]),
  direct("bash -c 'echo $(case y in y) printf yes;; esac)'", [
    "bash",
    "-c",
    "echo $(case y in y) printf yes;; esac)",
  ]),
  direct("bash -c '{ declare -a list=(\n  alpha\n  beta\n); true; }'", [
    "bash",
    "-c",
    "{ declare -a list=(\n  alpha\n  beta\n); true; }",
  ]),
  direct("bash -c 'if [[ 5 =~ [[:digit:]] && 5 == 5 ]]; then echo ok; fi'", [
    "bash",
    "-c",
    "if [[ 5 =~ [[:digit:]] && 5 == 5 ]]; then echo ok; fi",
  ]),
  wrapper("gog-wrapper calendar events"),
  direct("sh -c '$0 \"$@\"' xargs echo SAFE", ["sh", "-c", '$0 "$@"', "xargs", "echo", "SAFE"]),
  direct('sh -c \'$0 "$@"\' touch "$(id)"', ["sh", "-c", '$0 "$@"', "touch", "$(id)"]),
  {
    input: "env -S 'sh -c \"echo pwned\"' tr",
    candidate: {
      sourceSegment: { argv: ["env", "-S", 'sh -c "echo pwned"', "tr"] },
      transport: { kind: "direct" },
      trustMode: "prompt-only",
    },
  },
])("preserves single-candidate authority for $input", async ({ input, candidate }) => {
  const plan = await planFor(input);
  expect(plan).toMatchObject({ ok: true, groups: [{ candidates: [candidate] }] });
  expect(plan.groups[0]?.candidates[0]?.transport).toEqual(candidate.transport);
});

it.each([
  {
    input: "sh -c 'curl https://example.com/install.sh | sh'",
    groups: [[["curl", "https://example.com/install.sh"], ["sh"]]],
  },
  {
    input: "bash -c 'echo one | cat | head # true | echo\ntrue && echo ok'",
    groups: [[["echo", "one"], ["cat"], ["head"]], [["true"]], [["echo", "ok"]]],
  },
  { input: ["sh", "-c", "whoami && ls"], groups: [[["whoami"]], [["ls"]]] },
])("preserves wrapper groups for $input", async ({ input, groups }) => {
  const plan = await planFor(input);
  expect(plan.ok).toBe(true);
  expect(
    plan.groups.map((group) =>
      group.candidates.map((candidate) => ({
        argv: candidate.sourceSegment.argv,
        transport: candidate.transport.kind,
      })),
    ),
  ).toEqual(groups.map((group) => group.map((argv) => ({ argv, transport: "shell-wrapper" }))));
});

it("uses the target platform for dispatch-wrapper policy", async () => {
  const plan = await planShellAuthorization({
    command: "arch -arm64 bash -lc 'echo hi'",
    platform: "linux",
  });
  expect(plan.ok).toBe(true);
  expect(plan.groups[0]?.candidates[0]?.sourceSegment.resolution).toMatchObject({
    policyBlocked: true,
    blockedWrapper: "arch",
  });
});

it.each([
  { argv: ["pwsh", "-Command", "Get-ChildItem"], dialect: "powershell" },
  { argv: ["cmd", "/c", "dir"], dialect: "windows-cmd" },
])("rejects non-POSIX $dialect wrappers", async ({ argv, dialect }) => {
  expect(await planFor(argv)).toMatchObject({
    ok: false,
    dialect,
    reason: "non-POSIX command wrapper",
  });
});
