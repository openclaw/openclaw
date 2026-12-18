import { constants } from "node:os";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { parseCheckArgs } from "./lib/check-sources.mts";
import { printTimingSummary } from "./lib/check-timing-summary.mts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { runManagedCommand } from "./lib/managed-child-process.mts";

export async function main(argv = process.argv.slice(2)) {
  const scope = parseCheckArgs(argv).staged ? ["--staged"] : [];
  const largeChecks = [
    { name: "database-workers", args: ["check:database-workers", ...scope] },
    { name: "sql-portability", args: ["check:sql-portability", ...scope] },
    { name: "plugin-sdk-surface", args: ["plugin-sdk:surface:check"] },
  ];
  const checks = [
    { name: "lint-disables", args: ["check:lint-disables", ...scope] },
    { name: "runtime-process-lifecycle", args: ["check:runtime-process-lifecycle", ...argv] },
    { name: "config-docs", args: ["config:docs:check"] },
    { name: "plugin-inventory", args: ["plugins:inventory:check"] },
    { name: "plugin-sdk-exports", args: ["plugin-sdk:check-exports"] },
  ];
  const controller = new AbortController();
  const timings: Array<{ name: string; durationMs: number; status: number }> = [];
  let stopped: number | undefined;
  const stop = (code: number) => {
    stopped ??= code;
    controller.abort();
  };
  const worker = async (reserved: typeof checks = []) => {
    for (;;) {
      const check = reserved.shift() ?? checks.shift();
      if (!check || stopped !== undefined) {
        return;
      }
      const started = performance.now();
      const prefix = (stream: Readable | null) =>
        stream &&
        createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
          console.log(`[${check.name}] ${line}`);
        });
      console.log(`[${check.name}] started`);
      let status = 1;
      try {
        status = await runManagedCommand({
          bin: "pnpm",
          args: check.args,
          signal: controller.signal,
          requireProcessTreeExit: true,
          stdio: ["ignore", "pipe", "pipe"],
          onReady(child) {
            prefix(child.stdout);
            prefix(child.stderr);
          },
          onSignal(signal) {
            stop(128 + constants.signals[signal]);
          },
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          console.log(`[${check.name}] ${String(error)}`);
        }
      }
      timings.push({ name: check.name, durationMs: performance.now() - started, status });
      console.log(
        status === 0
          ? `[ok] ${check.name}`
          : `::error title=${check.name} failed::${check.name} failed (exit ${status})`,
      );
      if (status === 124 || status >= 128) {
        stop(status);
      }
    }
  };
  await Promise.all([worker(largeChecks), worker()]);
  printTimingSummary("repository-checks", timings);
  return stopped ?? (timings.some((result) => result.status !== 0) ? 1 : 0);
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = await main();
}
