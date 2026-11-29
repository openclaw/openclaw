/** Running allowlisted, read-only Composio tools through the Composio CLI, for the scribe readers. */
import { execFile } from "node:child_process";
import { readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";

/** A failed read: `problem` is the reason a reader prints, `message` what the CLI said. */
export class ReadError extends Error {
  constructor(problem, detail) {
    super(detail);
    this.problem = problem;
  }
}

// The CLI saves large answers under its output and session folders, which default to the
// system temporary folder. Both go in .composio under the working folder, so removing the
// run's working folder also removes any answer an interrupted read left behind.
const CLI_OUTPUT_DIR = path.resolve(".composio");

/** One CLI call without a shell. Resolves with exit code, stdout and stderr. */
export const cli = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      "composio",
      args,
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 15 * 60 * 1000,
        env: {
          ...process.env,
          COMPOSIO_RUN_OUTPUT_DIR: CLI_OUTPUT_DIR,
          COMPOSIO_SESSION_DIR: CLI_OUTPUT_DIR,
        },
      },
      (error, stdout, stderr) => {
        if (error && error.code === "ENOENT") {
          reject(new ReadError("cli-missing", "The Composio CLI (composio) is not on PATH."));
          return;
        }
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });

// The first line of what the CLI said, without the rest of its output.
const firstLine = (text) =>
  String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 300) ?? "";

const LINK_WORDS =
  /\b(?:no (?:active )?(?:connected account|connection)|not connected|composio link|connect(?:ion)? (?:required|not found))\b/i;
const LOGIN_WORDS =
  /\b(?:composio login|not (?:logged|signed) in|log in again|unauthori[sz]ed|api key)\b/i;

// The CLI saves a large answer to a file and prints only where it is (storedInFile and
// outputFilePath). Read the whole answer from that file, then remove the file and its folder,
// which hold the owner's data.
async function storedAnswer(stored, slug, failed) {
  const file = stored.outputFilePath;
  if (typeof file !== "string" || !path.isAbsolute(file)) {
    throw new ReadError(failed, slug + ": the answer was saved to a file the CLI did not name");
  }
  let answer;
  try {
    answer = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new ReadError(
      failed,
      slug +
        ": could not read the answer the CLI saved to a file (" +
        String(error?.code ?? error) +
        ")",
    );
  } finally {
    await rm(file, { force: true });
    await rmdir(path.dirname(file)).catch(() => {});
  }
  return answer;
}

/**
 * A reader over exactly the Composio tools in `reads` (name → slug). Its failures use
 * `notLinked` when the toolkit has no linked account and `failed` for any other tool failure.
 */
export function composioReader({ reads, notLinked, failed }) {
  const allowed = Object.freeze({ ...reads });
  // Run one allowlisted read and return its data. `tool` is a key of `reads`, never a slug.
  const read = async (tool, input, account) => {
    const slug = Object.hasOwn(allowed, tool) ? allowed[tool] : undefined;
    if (!slug) {
      throw new ReadError(failed, "Not a read this script runs: " + tool);
    }
    const args = ["execute", slug, "-d", JSON.stringify(input)];
    if (account) {
      args.push("--account", account);
    }
    const { code, stdout, stderr } = await cli(args);
    let result;
    try {
      result = JSON.parse(stdout);
    } catch {
      result = undefined;
    }
    if (result?.storedInFile === true) {
      result = await storedAnswer(result, slug, failed);
    }
    const error =
      typeof result?.error === "string" ? result.error : JSON.stringify(result?.error ?? "");
    const said = firstLine(result?.error ? error : "") || firstLine(stderr) || firstLine(stdout);
    if (code === 75) {
      throw new ReadError("temporary", said || slug + " can safely run again");
    }
    if (code !== 0 || !result || result.successful === false) {
      const problem = LINK_WORDS.test(said)
        ? notLinked
        : LOGIN_WORDS.test(said)
          ? "signed-out"
          : failed;
      throw new ReadError(problem, slug + ": " + (said || "exit " + code));
    }
    if (!("data" in result) && "data_preview" in result) {
      throw new ReadError(failed, slug + ": the answer was too large and came back shortened");
    }
    const data = "data" in result ? result.data : result;
    return data?.response_data ?? data;
  };
  // Confirms the CLI is signed in; `composio whoami` exits 0 with nothing on stdout when not.
  const signedIn = async () => {
    const whoami = await cli(["whoami"]);
    if (whoami.code !== 0 || !whoami.stdout.trim()) {
      throw new ReadError(
        "signed-out",
        "composio whoami reports no signed-in user; run composio login.",
      );
    }
  };
  return { read, signedIn };
}

/** Writes a reader failure as {ok: false, problem, detail} and sets exit code 2. */
export function reportFailure(error, failed) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      problem: error instanceof ReadError ? error.problem : failed,
      detail: error instanceof Error ? error.message : String(error),
    }) + "\n",
  );
  process.exitCode = 2;
}
