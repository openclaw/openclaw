import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { main as runControllerGuard } from "./check-control-ui-controllers.mts";
import { main as runSettingIdCheck } from "./check-control-ui-setting-ids.mts";
import { main as runTestSelectorCheck } from "./check-control-ui-test-selectors.mts";
import { main as runModelProfilesLint } from "./check-model-profiles-lint.mts";
import { main as runSourceCommentCheck } from "./check-source-comments.mts";
import { booleanFlag, parseFlagArgs, stringFlag } from "./lib/arg-utils.mts";
import { runWithFailedTrailer } from "./lib/failed-trailer.mts";
import { resolveRepoToolBinPath } from "./lib/local-check-runtime.mts";
import { runManagedCommand } from "./lib/managed-child-process.mts";
import { main as runOxlintShards } from "./run-oxlint-shards.mts";
import { runStylelint } from "./run-stylelint.mts";

await runWithFailedTrailer("lint", async () => {
  const args = parseFlagArgs(
    process.argv.slice(2),
    { base: "", staged: false, oxlint: new Array<string>() },
    [stringFlag("--base", "base"), booleanFlag("--staged", "staged")],
    {
      onUnhandledArg(arg, parsed) {
        parsed.oxlint.push(arg);
        return "handled";
      },
    },
  );
  let failure = 0;
  const collect = (status: number) => {
    const stopped = status === 124 || status >= 128;
    failure = stopped ? status : failure || status;
    process.exitCode = failure;
    return stopped;
  };
  const ratchetArgs = args.staged ? ["--staged"] : [];
  if (args.base) {
    ratchetArgs.push("--base", args.base);
  } else if (!args.staged && process.env.CHECKOUT_BASE_SHA) {
    ratchetArgs.push("--base", process.env.CHECKOUT_BASE_SHA, "--no-merge-base");
  }
  if (collect(runSourceCommentCheck(process.cwd(), ratchetArgs))) {
    return;
  }
  const hostedInventory =
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.PROFILE_RATCHET_JOB === "true" &&
    !args.staged &&
    !args.base;
  if (!hostedInventory && collect(runModelProfilesLint(process.cwd(), ratchetArgs))) {
    return;
  }
  if (collect(runControllerGuard(process.cwd(), ratchetArgs))) {
    return;
  }
  if (collect(runSettingIdCheck(process.cwd(), []))) {
    return;
  }
  if (collect(runTestSelectorCheck(process.cwd()))) {
    return;
  }
  const tsxPath = resolveRepoToolBinPath("tsx");
  const tsxImportSpecifier = pathToFileURL(createRequire(tsxPath).resolve("tsx")).href;

  if (
    collect(
      await runManagedCommand({
        bin: process.execPath,
        args: [
          "--import",
          tsxImportSpecifier,
          path.resolve("scripts", "control-ui-i18n-verify.ts"),
          "verify",
        ],
        env: process.env,
        requireProcessTreeExit: process.platform !== "win32",
      }),
    )
  ) {
    return;
  }
  if (collect(await runOxlintShards(args.oxlint))) {
    return;
  }
  collect(await runStylelint(["ui/src/**/*.css", "ui/public/themes/*.css"]));
});
