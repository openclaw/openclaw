import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { listAgentIds } from "../agents/agent-scope.js";
import { captureRuntimeConfigAsyncReader, readBestEffortConfig } from "../config/config.js";
import { CLAWHUB_TRUST_ERROR_CODE } from "../infra/clawhub-install-trust.js";
import {
  CLAWHUB_SKILLS_SH_REF_PREFIX,
  fetchClawHubSkillCard,
  type ClawHubSkillVerificationResponse,
} from "../infra/clawhub-skills.js";
import { formatErrorMessage } from "../infra/errors.js";
import { normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveSkillStatusEntry } from "../skills/discovery/skill-index.js";
import type { SkillStatusReport } from "../skills/discovery/status.types.js";
import {
  installSkillFromClawHub,
  readTrackedClawHubSkillSlugs,
  resolveClawHubSkillVerificationTarget,
  updateSkillsFromClawHub,
  verifySkillWithClawHub,
} from "../skills/lifecycle/clawhub.js";
import {
  installSkillFromSource,
  isSkillSourceInstallSpec,
} from "../skills/lifecycle/source-install.js";
import { CONFIG_DIR } from "../utils.js";
import { resolveClawHubInstallConfirmation } from "./clawhub-install-confirmation.js";
import { resolveOptionFromCommand, runCommandWithRuntime } from "./cli-utils.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { formatCliJsonFailure } from "./failure-output.js";
import { canFallbackToImplicitLocalGateway } from "./gateway-rpc.js";
import { formatDocsHelp } from "./help-format.js";
import { resolveInstallPolicyWarningAcknowledgementCliOptions } from "./install-policy-warning-acknowledgement.js";
import { exitCliAfterOutput } from "./one-shot-exit.js";
import { setCommandJsonMode } from "./program/json-mode.js";
import {
  callSkillsGateway,
  normalizeExplicitAgentId,
  resolveSkillsWorkspace,
  type ResolvedSkillsWorkspace,
} from "./skills-cli-gateway.js";
import { buildSkillVerificationOutput } from "./skills-cli-verification-output.js";
import { formatSkillInfo, formatSkillsCheck, formatSkillsList } from "./skills-cli.format.js";
import { registerSkillsLibraryCli } from "./skills-library-cli.js";
import { isSkillsMachineOutput } from "./skills-output-mode.js";
import { registerSkillsSearchCli } from "./skills-search-cli.js";

const skillInstallLogger = {
  info: (message: string) => defaultRuntime.log(message),
  warn: (message: string) =>
    defaultRuntime.log(message.includes("╭─") ? message : theme.warn(message)),
};

function isClawHubSkillBlockedCliFailure(result: { code?: string; warning?: string }): boolean {
  return (
    result.code === CLAWHUB_TRUST_ERROR_CODE.CLAWHUB_DOWNLOAD_BLOCKED &&
    typeof result.warning === "string" &&
    result.warning.trim().length > 0
  );
}

const GATEWAY_SKILLS_REFRESH_TIMEOUT_MS = 120_000;

const INVALID_SKILLS_STATUS_REPLY =
  "Gateway skills.status reply did not include a valid skills report. Try again, or contact the Gateway admin if the problem persists.";

const SKILL_REQUIREMENT_KEYS = ["bins", "anyBins", "env", "config", "os"] as const;

function isSkillRequirementMap(value: unknown): boolean {
  return isRecord(value) && SKILL_REQUIREMENT_KEYS.every((key) => isStringArray(value[key]));
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isSkillStatusEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.skillKey === "string" &&
    typeof value.description === "string" &&
    typeof value.source === "string" &&
    typeof value.bundled === "boolean" &&
    typeof value.filePath === "string" &&
    typeof value.eligible === "boolean" &&
    typeof value.disabled === "boolean" &&
    typeof value.blockedByAllowlist === "boolean" &&
    isOptionalBoolean(value.blockedByAgentFilter) &&
    isOptionalBoolean(value.modelVisible) &&
    isOptionalBoolean(value.userInvocable) &&
    isOptionalBoolean(value.commandVisible) &&
    isSkillRequirementMap(value.requirements) &&
    isSkillRequirementMap(value.missing) &&
    Array.isArray(value.install) &&
    value.install.every((option) => isRecord(option) && typeof option.label === "string") &&
    (value.emoji === undefined || typeof value.emoji === "string") &&
    (value.homepage === undefined || typeof value.homepage === "string") &&
    (value.primaryEnv === undefined || typeof value.primaryEnv === "string")
  );
}

function isSkillsStatusReport(value: unknown): value is SkillStatusReport {
  return (
    isRecord(value) &&
    typeof value.workspaceDir === "string" &&
    typeof value.managedSkillsDir === "string" &&
    (value.agentId === undefined || typeof value.agentId === "string") &&
    (value.agentSkillFilter === undefined || isStringArray(value.agentSkillFilter)) &&
    Array.isArray(value.skills) &&
    value.skills.every(isSkillStatusEntry)
  );
}

async function refreshLocalGatewaySkills(
  target: Pick<ResolvedSkillsWorkspace, "config"> & { agentId?: string },
): Promise<void> {
  try {
    const { isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
    if (!(await isImplicitLocalGatewayTarget({ config: target.config }))) {
      return;
    }
    const agentId = target.agentId ?? listAgentIds(target.config)[0];
    if (!agentId) {
      return;
    }
    await callSkillsGateway({
      config: target.config,
      method: "skills.status",
      params: { agentId, refresh: true },
      timeoutMs: GATEWAY_SKILLS_REFRESH_TIMEOUT_MS,
    });
  } catch (error) {
    skillInstallLogger.warn(
      `Skill files changed, but local Gateway refresh failed: ${formatErrorMessage(error)}. Restart the Gateway to refresh skills.`,
    );
  }
}

async function loadSkillsStatusReport(
  agentId: string | undefined,
  signal?: AbortSignal,
): Promise<SkillStatusReport> {
  const config = await readBestEffortConfig({ observe: false, pluginValidation: "core-only" });
  const requestStatus = async (id?: string) => {
    const report = await callSkillsGateway<unknown>({
      config,
      method: "skills.status",
      params: id === undefined ? {} : { agentId: id },
      signal,
    });
    if (!isSkillsStatusReport(report)) {
      throwExpectedCliError(INVALID_SKILLS_STATUS_REPLY);
    }
    return report;
  };
  const { isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
  if (!(await isImplicitLocalGatewayTarget({ config }))) {
    if (agentId === undefined) {
      return requestStatus();
    }
    const explicit = normalizeAgentIdSelectorStrict(agentId);
    if (explicit.ok) {
      return requestStatus(explicit.value);
    }
  }
  const resolved = await resolveSkillsWorkspace({ config, agentId, useSystemAgent: true });
  try {
    return await requestStatus(resolved.agentId);
  } catch (error) {
    signal?.throwIfAborted();
    if (
      !(await canFallbackToImplicitLocalGateway({
        config: resolved.config,
        error,
        legacyMethod: "skills.status",
        legacyAgentId: true,
      }))
    ) {
      throw error;
    }
    const { prepareWorkspaceSkillStatus } = await import("../skills/discovery/status.js");
    return prepareWorkspaceSkillStatus(resolved.workspaceDir, {
      config: resolved.config,
      agentId: resolved.agentId,
    }).then(({ report }) => report);
  }
}

async function runSkillsAction(
  render: (report: SkillStatusReport, agentId?: string) => string,
  agentId: string | undefined,
): Promise<void> {
  const signal = getAsyncWorkSignal();
  await runCommandWithRuntime(defaultRuntime, async () => {
    try {
      const report = await loadSkillsStatusReport(agentId, signal);
      if (!signal?.aborted) {
        defaultRuntime.writeStdout(render(report, agentId));
      }
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
    }
  });
}

async function resolveClawHubTargetWorkspace(
  command: Command,
  opts: { global?: boolean },
  reportError: (message: string) => void = defaultRuntime.error,
): Promise<
  (Pick<ResolvedSkillsWorkspace, "config" | "workspaceDir"> & { agentId?: string }) | undefined
> {
  const agentId = normalizeExplicitAgentId(resolveOptionFromCommand<string>(command, "agent"));
  if (opts.global && agentId) {
    reportError("Use either --global or --agent, not both.");
    defaultRuntime.exit(1);
    return undefined;
  }
  if (opts.global) {
    return { config: await captureRuntimeConfigAsyncReader()(), workspaceDir: CONFIG_DIR };
  }
  return resolveSkillsWorkspace({ agentId });
}

function shouldFailSkillVerification(result: ClawHubSkillVerificationResponse): boolean {
  const envelope = result as { ok: unknown; decision: unknown };
  return envelope.ok !== true || envelope.decision !== "pass";
}

function readVerifiedSkillCardUrl(
  result: ClawHubSkillVerificationResponse,
): { ok: true; url: string } | { ok: false; error: string } {
  if (!result.card || typeof result.card !== "object" || Array.isArray(result.card)) {
    return { ok: false, error: "ClawHub verification response did not include a Skill Card URL." };
  }
  const card = result.card as { available?: unknown; url?: unknown };
  if (card.available === false) {
    return { ok: false, error: "Skill Card is not available." };
  }
  const url = normalizeOptionalString(card.url);
  if (!url) {
    return { ok: false, error: "ClawHub verification response did not include a Skill Card URL." };
  }
  return { ok: true, url };
}

export async function registerSkillsCli(program: Command, argv: readonly string[] = process.argv) {
  const skills = program
    .command("skills")
    .description("List and inspect available skills")
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .option("--json", "Output as JSON", false)
    .addHelpText("after", () => formatDocsHelp("/cli/skills"));
  const hasJsonOutput = (opts?: { json?: boolean }): boolean =>
    Boolean(opts?.json || skills.opts<{ json?: boolean }>().json);
  const reportAction =
    (format: typeof formatSkillsList) =>
    (opts: Parameters<typeof formatSkillsList>[1], command: Command) =>
      runSkillsAction(
        (report, agentId) => format(report, { ...opts, json: hasJsonOutput(opts) }, agentId),
        resolveOptionFromCommand<string>(command, "agent"),
      );
  const runSkillsList = reportAction(formatSkillsList);
  setCommandJsonMode(skills, "output", ({ argv: commandArgv, command }) =>
    isSkillsMachineOutput(commandArgv, command),
  );
  registerSkillsLibraryCli(skills);

  registerSkillsSearchCli(skills);

  skills
    .command("install")
    .description("Install a skill from ClawHub, git, or a local directory")
    .argument(
      "<skill-ref>",
      "ClawHub skill ref (@owner/slug or skills-sh:owner/repo/slug), git:<repo>, or local skill directory",
    )
    .option("--json", "Output as JSON", false)
    .option("--version <version>", "Install a specific version")
    .option("--force", "Overwrite an existing workspace skill", false)
    .option(
      "--force-install",
      "Install a pending GitHub-backed skill before ClawHub scan completes",
      false,
    )
    .option(
      "--acknowledge-install-policy-warning",
      "Acknowledge security.installPolicy warnings without prompting; blocks and failures remain terminal",
      false,
    )
    .option("--global", "Install into the shared managed skills directory", false)
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .option("--as <slug>", "Install a git/local skill under this slug")
    .addHelpText(
      "after",
      "\nExamples:\n  openclaw skills install @owner/weather\n  openclaw skills install skills-sh:owner/repo/weather\n",
    )
    .action(
      async (
        slug: string,
        opts: {
          json?: boolean;
          version?: string;
          force?: boolean;
          forceInstall?: boolean;
          acknowledgeInstallPolicyWarning?: boolean;
          global?: boolean;
          agent?: string;
          as?: string;
        },
        command: Command,
      ) => {
        const json = hasJsonOutput(opts);
        const reportInstallError = json
          ? (message: string) => defaultRuntime.writeJson(formatCliJsonFailure(message))
          : defaultRuntime.error;
        try {
          if (opts.as !== undefined && !opts.as.trim()) {
            throw new Error("--as must not be blank");
          }
          if (opts.version !== undefined && !opts.version.trim()) {
            throw new Error("--version must not be blank");
          }
          const target = await resolveClawHubTargetWorkspace(command, opts, reportInstallError);
          if (!target) {
            return;
          }
          const { config, workspaceDir } = target;
          if (slug.trim().startsWith("skills-sh/")) {
            reportInstallError(`Invalid skills.sh skill reference: ${slug}`);
            defaultRuntime.exit(1);
            return;
          }
          if (isSkillSourceInstallSpec(slug)) {
            const clawHubOnlyOption = [
              opts.version && "--version",
              opts.forceInstall && "--force-install",
            ].find(Boolean);
            if (clawHubOnlyOption) {
              reportInstallError(
                `${clawHubOnlyOption} is only supported for ClawHub skill installs.`,
              );
              defaultRuntime.exit(1);
              return;
            }
            const result = await installSkillFromSource({
              workspaceDir,
              spec: slug,
              slug: opts.as,
              force: Boolean(opts.force),
              config,
              ...resolveInstallPolicyWarningAcknowledgementCliOptions({
                allowPrompt: !json,
                acknowledgeInstallPolicyWarning: opts.acknowledgeInstallPolicyWarning,
              }),
              logger: skillInstallLogger,
            });
            await refreshLocalGatewaySkills(target);
            if (json) {
              const { source, targetDir } = result;
              return defaultRuntime.writeJson({ ok: true, slug: result.slug, source, targetDir });
            }
            defaultRuntime.log(
              `Installed ${result.slug} from ${result.source} -> ${result.targetDir}`,
            );
            return;
          }
          if (opts.as) {
            reportInstallError(
              "--as is only supported for git and local directory skill installs.",
            );
            defaultRuntime.exit(1);
            return;
          }
          if (slug.trim().startsWith(CLAWHUB_SKILLS_SH_REF_PREFIX) && opts.version) {
            reportInstallError("--version is not supported for skills-sh references.");
            defaultRuntime.exit(1);
            return;
          }
          const result = await installSkillFromClawHub({
            workspaceDir,
            slug,
            version: opts.version,
            force: Boolean(opts.force),
            config,
            ...resolveInstallPolicyWarningAcknowledgementCliOptions({
              allowPrompt: !json,
              acknowledgeInstallPolicyWarning: opts.acknowledgeInstallPolicyWarning,
            }),
            ...(opts.forceInstall ? { forceInstall: true } : {}),
            confirmInstall: json ? undefined : resolveClawHubInstallConfirmation(),
            logger: skillInstallLogger,
          });
          if (!result.ok) {
            if (json || !isClawHubSkillBlockedCliFailure(result)) {
              reportInstallError(result.error);
            }
            defaultRuntime.exit(1);
            return;
          }
          await refreshLocalGatewaySkills(target);
          if (json) {
            const { version, targetDir } = result;
            return defaultRuntime.writeJson({ ok: true, slug: result.slug, version, targetDir });
          }
          defaultRuntime.log(`Installed ${result.slug}@${result.version} -> ${result.targetDir}`);
        } catch (err) {
          if (err instanceof ExitError) {
            throw err;
          }
          reportInstallError(formatErrorMessage(err));
          defaultRuntime.exit(1);
        }
      },
    );

  skills
    .command("update")
    .description("Update ClawHub-installed skills in the active or shared managed directory")
    .argument("[skill-ref]", "Single ClawHub skill ref (@owner/slug)")
    .option("--all", "Update all tracked ClawHub skills", false)
    .option("--json", "Output as JSON", false)
    .option("--force", "Replace installed skills even when they have local changes", false)
    .option(
      "--force-install",
      "Install a pending GitHub-backed skill before ClawHub scan completes",
      false,
    )
    .option(
      "--acknowledge-install-policy-warning",
      "Acknowledge security.installPolicy warnings without prompting; blocks and failures remain terminal",
      false,
    )
    .option("--global", "Update skills in the shared managed skills directory", false)
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .action(
      async (
        slug: string | undefined,
        opts: {
          all?: boolean;
          json?: boolean;
          force?: boolean;
          forceInstall?: boolean;
          acknowledgeInstallPolicyWarning?: boolean;
          global?: boolean;
          agent?: string;
        },
        command: Command,
      ) => {
        const json = hasJsonOutput(opts);
        const reportError = json
          ? (message: string) => defaultRuntime.writeJson(formatCliJsonFailure(message))
          : defaultRuntime.error;
        try {
          if (!slug && !opts.all) {
            reportError("Provide a skill slug or use --all.");
            defaultRuntime.exit(1);
            return;
          }
          if (slug && opts.all) {
            reportError("Use either a skill slug or --all.");
            defaultRuntime.exit(1);
            return;
          }
          const target = await resolveClawHubTargetWorkspace(command, opts, reportError);
          if (!target) {
            return;
          }
          const tracked = await readTrackedClawHubSkillSlugs(target.workspaceDir);
          if (opts.all && tracked.length === 0) {
            if (json) {
              defaultRuntime.writeJson({ ok: true, results: [] });
            } else {
              defaultRuntime.log("No tracked ClawHub skills to update.");
            }
            return;
          }
          const signal = getAsyncWorkSignal();
          const results = await updateSkillsFromClawHub({
            workspaceDir: target.workspaceDir,
            slug,
            ...(opts.force ? { force: true } : {}),
            ...(opts.forceInstall ? { forceInstall: true } : {}),
            ...resolveInstallPolicyWarningAcknowledgementCliOptions({
              allowPrompt: !json,
              acknowledgeInstallPolicyWarning: opts.acknowledgeInstallPolicyWarning,
            }),
            logger: skillInstallLogger,
            config: target.config,
            signal,
          });
          if (results.some((result) => result.ok)) {
            await refreshLocalGatewaySkills(target);
          }
          if (json) {
            const interrupted = signal?.aborted === true;
            const jsonResults = results.map((result) =>
              !result.ok && result.code === "force_required"
                ? {
                    ...result,
                    hint: "Re-run with --force to update anyway; forcing replaces the installed skill directory and discards local changes.",
                  }
                : result,
            );
            const ok = !interrupted && jsonResults.every((result) => result.ok);
            defaultRuntime.writeJson({
              ok,
              ...(interrupted ? { interrupted: true } : {}),
              results: jsonResults,
            });
            if (!ok && !interrupted) {
              exitCliAfterOutput(defaultRuntime, 1);
            }
            return;
          }
          let failed = false;
          for (const result of results) {
            if (!result.ok) {
              failed = true;
              if (result.code === "force_required") {
                defaultRuntime.error(`${result.error} Re-run with --force to update it anyway.`);
              } else if (!isClawHubSkillBlockedCliFailure(result)) {
                defaultRuntime.error(result.error);
              }
              continue;
            }
            if (result.changed) {
              defaultRuntime.log(
                `Updated ${result.slug}: ${result.previousVersion ?? "unknown"} -> ${result.version}`,
              );
              continue;
            }
            defaultRuntime.log(`Reinstalled ${result.slug}@${result.version}`);
          }
          if (failed) {
            defaultRuntime.exit(1);
          }
        } catch (err) {
          if (err instanceof ExitError) {
            throw err;
          }
          reportError(formatErrorMessage(err));
          defaultRuntime.exit(1);
        }
      },
    );

  skills
    .command("verify")
    .description("Verify a ClawHub skill with ClawHub")
    .argument("<skill-ref>", "ClawHub skill ref (@owner/slug)")
    .option("--version <version>", "Verify a specific version")
    .option("--tag <tag>", "Verify a dist tag")
    .option("--card", "Print the generated Skill Card Markdown", false)
    .option("--json", "Output as JSON", false)
    .option(
      "--global",
      "Resolve installed skill metadata from the shared managed skills directory",
      false,
    )
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .addHelpText("after", "\nExamples:\n  openclaw skills verify @owner/weather\n")
    .action(
      async (
        slug: string,
        opts: {
          version?: string;
          tag?: string;
          card?: boolean;
          json?: boolean;
          global?: boolean;
          agent?: string;
        },
        command: Command,
      ) => {
        const signal = getAsyncWorkSignal();
        if (signal?.aborted) {
          return;
        }
        let exitCode: number | undefined;
        const reportError =
          hasJsonOutput(opts) || opts.card !== true
            ? (message: string) => defaultRuntime.writeJson(formatCliJsonFailure(message))
            : defaultRuntime.error;
        try {
          if (opts.version !== undefined && !opts.version.trim()) {
            throw new Error("--version must not be blank");
          }
          if (opts.tag !== undefined && !opts.tag.trim()) {
            throw new Error("--tag must not be blank");
          }
          const workspace = await resolveClawHubTargetWorkspace(command, opts, reportError);
          if (!workspace || signal?.aborted) {
            return;
          }
          const target = await resolveClawHubSkillVerificationTarget({
            workspaceDir: workspace.workspaceDir,
            slug,
            version: opts.version,
            tag: opts.tag,
          });
          if (signal?.aborted) {
            return;
          }
          if (!target.ok) {
            reportError(target.error);
            exitCode = 1;
          } else {
            const result = await verifySkillWithClawHub({
              slug: target.slug,
              ...(target.ownerHandle ? { ownerHandle: target.ownerHandle } : {}),
              ...(target.requestedReference
                ? { requestedReference: target.requestedReference }
                : {}),
              version: target.version,
              tag: target.tag,
              baseUrl: target.baseUrl,
              signal,
            });
            if (signal?.aborted) {
              return;
            }
            if (!result.ok) {
              reportError(result.error);
              exitCode = 1;
            } else if (opts.card && !hasJsonOutput(opts)) {
              const verification = result.value;
              const cardUrl = readVerifiedSkillCardUrl(verification);
              if (!cardUrl.ok) {
                reportError(cardUrl.error);
                exitCode = 1;
              } else {
                const card = await fetchClawHubSkillCard({
                  url: cardUrl.url,
                  baseUrl: target.baseUrl,
                  signal,
                });
                if (signal?.aborted) {
                  return;
                }
                defaultRuntime.writeStdout(card.endsWith("\n") ? card : `${card}\n`);
                exitCode = shouldFailSkillVerification(verification) ? 1 : undefined;
              }
            } else {
              const verification = result.value;
              defaultRuntime.writeJson(buildSkillVerificationOutput(verification, target));
              exitCode = shouldFailSkillVerification(verification) ? 1 : undefined;
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            return;
          }
          if (err instanceof ExitError) {
            throw err;
          }
          reportError(formatErrorMessage(err));
          exitCode = 1;
        }
        if (exitCode) {
          exitCliAfterOutput(defaultRuntime, exitCode);
        }
      },
    );

  skills
    .command("list")
    .description("List all available skills")
    .option("--json", "Output as JSON", false)
    .option("--eligible", "Show only eligible (ready to use) skills", false)
    .option("-v, --verbose", "Show more details including missing requirements", false)
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .action(runSkillsList);

  skills
    .command("info")
    .description("Show detailed information about a skill")
    .argument("<name>", "Skill name")
    .option("--json", "Output as JSON", false)
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .action(async (name: string, opts: { json?: boolean; agent?: string }, command: Command) => {
      const signal = getAsyncWorkSignal();
      let skillFound = false;
      await runSkillsAction(
        (report, agentId) => {
          skillFound = resolveSkillStatusEntry(report.skills, name) !== null;
          return formatSkillInfo(report, name, { json: hasJsonOutput(opts) }, agentId);
        },
        resolveOptionFromCommand<string>(command, "agent"),
      );
      if (!skillFound && !signal?.aborted) {
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("lint")
    .description("Find missing file references in a local agent’s skills")
    .argument(
      "[project-directory]",
      "Include skills and source files from this execution workspace",
    )
    .option("--agent <id>", "Select the agent whose skills to lint")
    .option("--json", "Output as JSON", false)
    .action(async (directory: string | undefined, opts: { json?: boolean }, command: Command) => {
      const { lintAgentSkills } = await import("./skills-lint.js");
      const report = await lintAgentSkills(
        resolveOptionFromCommand<string>(command, "agent"),
        directory,
      );
      const { skills: count, findings } = report;
      if (hasJsonOutput(opts)) {
        defaultRuntime.writeJson(report);
      } else {
        const lines = findings.map(
          ({ skill, file, line, target }) => terminalText`${skill} (${file}:${line}): ${target}`,
        );
        const missing = findings.length
          ? `${findings.length} missing file reference${findings.length === 1 ? "" : "s"}.`
          : "No missing file references.";
        lines.push(`Checked ${count} skill${count === 1 ? "" : "s"}. ${missing}`);
        defaultRuntime.writeStdout(lines.join("\n") + "\n");
      }
      if (findings.length) {
        exitCliAfterOutput(defaultRuntime, 1);
      }
    });

  skills
    .command("check")
    .description("Check which skills are ready, visible, or missing requirements")
    .option("--agent <id>", "Target agent workspace (defaults to cwd-inferred, then default agent)")
    .option("--json", "Output as JSON", false)
    .action(reportAction(formatSkillsCheck));

  skills.action(runSkillsList);
  await registerSkillsPluginSubcommands(program, skills, argv);
}

async function registerSkillsPluginSubcommands(
  program: Command,
  skills: Command,
  argv: readonly string[],
): Promise<void> {
  const { resolveCliArgvInvocation } = await import("./argv-invocation.js");
  const { commandPath } = resolveCliArgvInvocation([...argv]);
  if (
    commandPath[0] !== "skills" ||
    skills.commands.some((command) => command.name() === commandPath[1])
  ) {
    return;
  }
  const { hasFlag } = await import("./argv.js");
  const parentHelp =
    commandPath.length === 1 && (hasFlag([...argv], "--help") || hasFlag([...argv], "-h"));
  if (commandPath.length === 1 && !parentHelp) {
    return;
  }
  const { withConsoleLogsRoutedToStderrForJson } = await import("./json-output-mode.js");
  const { registerPluginCliCommandsFromValidatedConfig } = await import("../plugins/cli.js");
  await withConsoleLogsRoutedToStderrForJson(
    argv,
    async () =>
      await registerPluginCliCommandsFromValidatedConfig(program, undefined, undefined, {
        mode: parentHelp ? "metadata" : "lazy",
        primary: "skills",
      }),
  );
}
