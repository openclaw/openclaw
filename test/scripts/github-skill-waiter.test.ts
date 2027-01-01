import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const guide = readFileSync(new URL("../../skills/github/SKILL.md", import.meta.url), "utf8");
const section = guide.split(/^### Wait for CI\r?$/m)[1]?.split(/^#{2,3} /m)[0];
const waiter = section?.match(/^```bash\r?\n([\s\S]*?)^```\r?$/m)?.[1];
if (!waiter) {
  throw new Error("Missing Bash waiter in the GitHub skill's Wait for CI section");
}

const fixture = `
grep_bin=$(type -P grep || command -p -v grep) || exit 98
PATH=/dev/null
grep() { "$grep_bin" "$@"; }
git() { echo tip; }
polls=("$@")
poll=0
sleep() { echo WAIT >&2; (( ++poll < \${#polls[@]} )) || exit 99; }
gh() {
  case \${polls[poll]}:$1 in
    error:pr) return 1 ;;
    empty:pr) return 0 ;;
    old:pr) echo old ;;
    *:pr) echo tip ;;
    *) if [[ $2 == --paginate ]]; then
         [[ \${polls[poll]} != checks-error ]] || return 1
         echo 'completed success test'
       fi ;;
  esac
}
`;

// Git for Windows puts its own Bash on a shell alias's PATH, including for per-user installs.
const [command, ...args]: [string, ...string[]] =
  process.platform === "win32"
    ? ["git", "-c", "alias.waiter-test=!exec bash -s", "waiter-test"]
    : ["bash", "-s"];

it.each([
  ["error error error error error", 2, "API-ERROR tip"],
  ["empty empty empty empty empty", 2, "API-ERROR tip"],
  ["error checks-error error checks-error error", 2, "API-ERROR tip"],
  ["error error error error old", 11, "HEAD-MOVED expected=tip actual=old"],
  ["error error error old error error error error pass", 0, "PASS tip"],
] as const)("runs the documented CI waiter for %s", (polls, status, message) => {
  const steps = polls.split(" ");
  const result = spawnSync(command, args, {
    input: `set -- ${polls}\n${fixture}${waiter}`,
    encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(status);
  expect(result.stdout.trim()).toBe(message);
  expect(result.stderr.match(/^WAIT\r?$/gm)).toHaveLength(steps.length - 1);
});
