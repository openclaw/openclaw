import fs from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import { getPrimaryCommand } from "../cli/argv.js";
import { formatCliCommand } from "../cli/command-format.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../infra/install-owner.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { DoctorOptions } from "./doctor-prompter.js";
import { isServiceRepairDeferred } from "./doctor-service-repair-policy.js";

async function resolveComparablePath(target: string): Promise<string> {
  return await fs.realpath(target).catch(() => path.resolve(target));
}

async function detectOpenClawGitCheckout(root: string): Promise<"git" | "not-git" | "unknown"> {
  const res = await runCommandWithTimeout(["git", "-C", root, "rev-parse", "--show-toplevel"], {
    timeoutMs: 5000,
  }).catch(() => null);
  if (!res) {
    return "unknown";
  }
  if (res.code !== 0) {
    // Avoid noisy "Update via package manager" notes when git is missing/broken,
    // but do show it when this is clearly not a git checkout.
    if (normalizeLowercaseStringOrEmpty(res.stderr).includes("not a git repository")) {
      return "not-git";
    }
    return "unknown";
  }
  const gitRoot = res.stdout.trim();
  return (await resolveComparablePath(gitRoot)) === (await resolveComparablePath(root))
    ? "git"
    : "not-git";
}

export async function maybeOfferUpdateBeforeDoctor(params: {
  options: DoctorOptions;
  root: string | null;
  confirm: (p: { message: string; initialValue: boolean }) => Promise<boolean>;
  outro: (message: string) => void;
}): Promise<boolean> {
  const installOwner = await readInstallOwner(params.root);
  if (installOwner) {
    note(formatInstallOwnerMessage(installOwner), "Update");
    return false;
  }
  const updateInProgress = isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS);
  const canOfferUpdate =
    !updateInProgress &&
    process.env.OPENCLAW_DOCTOR_UPDATE_ACCEPTED !== "1" &&
    params.options.nonInteractive !== true &&
    params.options.yes !== true &&
    params.options.repair !== true &&
    process.stdin.isTTY;
  if (!canOfferUpdate || !params.root) {
    return false;
  }

  const git = await detectOpenClawGitCheckout(params.root);
  if (git === "git") {
    if (isServiceRepairDeferred()) {
      note(
        "Update through the external supervisor's stop/update/finalize/restart workflow. Continuing Doctor without updating OpenClaw.",
        "Update",
      );
      return false;
    }
    const shouldUpdate = await params.confirm({
      message: "Update OpenClaw from git before running doctor?",
      initialValue: true,
    });
    if (!shouldUpdate) {
      return false;
    }
    const { updateCommand } = await import("../cli/update-cli/update-command.js");
    let handled: boolean | undefined;
    let readinessUnverified = false;
    const release = await updateCommand({
      sourceUpdate: { root: params.root },
      timeout: String(UPDATE_RUNNER_TIMEOUT_MS / 1000),
      onResult: (result) => {
        readinessUnverified =
          result.status === "skipped" &&
          (result.reason === "gateway-readiness-unverified" || result.reason === "still-starting");
        handled = result.status === "ok" || readinessUnverified;
      },
    });
    if (release?.status === "succeeded") {
      // The release owner verified Gateway readiness, not interactive Doctor.
      const { runRespawnChildWithSignalBridge } =
        await import("../process/respawn-child-runner.js");
      const args =
        getPrimaryCommand(process.argv) === "doctor" ? process.argv.slice(2) : ["doctor"];
      params.outro("Update completed. Continuing Doctor with the active OpenClaw release.");
      process.exitCode = await runRespawnChildWithSignalBridge({
        command: process.execPath,
        args: [release.launcher, ...args],
        env: { ...process.env, OPENCLAW_DOCTOR_UPDATE_ACCEPTED: "1" },
        onError: (error) => params.outro("Could not start the active Doctor: " + String(error)),
      });
      return true;
    }
    if (release) {
      // An unobserved or still-running activation can outlive the client.
      // The updater printed its outcome; do not reopen state in this process.
      return release.status === "running" || release.status === undefined;
    }
    if (handled) {
      params.outro(
        readinessUnverified
          ? "OpenClaw installed; Gateway readiness remains unverified. Keep recovery backups and check `openclaw gateway status --deep`."
          : "Update completed (doctor already ran as part of the update).",
      );
    }
    return handled ?? true;
  }

  if (git === "not-git") {
    note(
      [
        "This install is not a git checkout.",
        `Run \`${formatCliCommand("openclaw update")}\` to update via your package manager (npm/pnpm), then rerun doctor.`,
      ].join("\n"),
      "Update",
    );
  }

  return false;
}
