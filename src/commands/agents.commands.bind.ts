import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { listAgentIds, resolveAgentOperationAgentId } from "../agents/agent-scope-config.js";
import { formatCliCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { isRouteBinding, listRouteBindings } from "../config/bindings.js";
import { replaceConfigFile } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { normalizeAgentId, normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
import { defaultRuntime as runtime, writeRuntimeJson } from "../runtime.js";
import {
  bindingSessionFields,
  describeBinding,
  describeBindingConflict,
  describeBindingDetails,
} from "./agents.binding-format.js";
import { requireValidConfig, requireValidConfigForWrite } from "./config-validation.js";

type AgentConfig = NonNullable<Awaited<ReturnType<typeof requireValidConfig>>>;

function resolveTargetAgentId(params: {
  cfg: AgentConfig;
  agentInput: string | undefined;
}): string {
  const normalized =
    params.agentInput === undefined ? null : normalizeAgentIdSelectorStrict(params.agentInput);
  if (normalized && !normalized.ok) {
    throwExpectedCliError(
      `Agent "${params.agentInput}" not found. Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
  }
  const agentId = normalized?.value ?? resolveAgentOperationAgentId(params.cfg);
  if (!listAgentIds(params.cfg).includes(agentId)) {
    throwExpectedCliError(
      `Agent "${agentId}" not found. Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
  }
  return agentId;
}

export async function agentsBindingsCommand(opts: { agent?: string; json?: boolean }) {
  const cfg = await requireValidConfig(runtime, { skipPluginValidation: true });
  if (!cfg) {
    return;
  }

  const filterAgentId =
    opts.agent === undefined ? undefined : resolveTargetAgentId({ cfg, agentInput: opts.agent });

  const filtered = listRouteBindings(cfg).filter(
    (binding) => !filterAgentId || normalizeAgentId(binding.agentId) === filterAgentId,
  );
  if (opts.json) {
    runtime.writeJson(
      filtered.map((binding) => ({
        agentId: normalizeAgentId(binding.agentId),
        match: binding.match,
        description: describeBinding(binding),
        ...bindingSessionFields(binding),
      })),
    );
    return;
  }

  if (filtered.length === 0) {
    runtime.log(
      filterAgentId
        ? terminalText`No routing bindings for agent "${filterAgentId}".`
        : "No routing bindings.",
    );
    return;
  }

  runtime.log(
    [
      "Routing bindings:",
      ...filtered.map(
        (binding) =>
          terminalText`- ${normalizeAgentId(binding.agentId)} <- ${describeBindingDetails(binding)}`,
      ),
    ].join("\n"),
  );
}

export async function agentsUpdateBindingsCommand(
  operation: "bind" | "unbind",
  opts: {
    agent?: string;
    bind?: string[];
    all?: boolean;
    json?: boolean;
  },
) {
  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return;
  }
  const cfg = writeSnapshot.snapshot.sourceConfig;
  const agentId = resolveTargetAgentId({ cfg, agentInput: opts.agent });
  if (operation === "unbind" && opts.all && (opts.bind?.length ?? 0) > 0) {
    throwExpectedCliError("Use either --all or --bind, not both.");
  }

  const removeAll = operation === "unbind" && opts.all;
  const binding = operation === "bind";
  let result: ReturnType<
    | (typeof import("./agents.bindings.js"))["applyAgentBindings"]
    | (typeof import("./agents.bindings.js"))["removeAgentBindings"]
  >;
  if (removeAll) {
    const existing = listRouteBindings(cfg);
    const removed = existing.filter((entry) => normalizeAgentId(entry.agentId) === agentId);
    const remaining = [
      ...existing.filter((entry) => normalizeAgentId(entry.agentId) !== agentId),
      ...(cfg.bindings ?? []).filter((entry) => !isRouteBinding(entry)),
    ];
    result = {
      config: { ...cfg, bindings: remaining.length > 0 ? remaining : undefined },
      removed,
      missing: [],
      conflicts: [],
    };
  } else {
    const specs = normalizeStringEntries(opts.bind);
    if (specs.length === 0) {
      throwExpectedCliError(
        binding
          ? "Provide at least one --bind <channel[:accountId]>."
          : "Provide at least one --bind <channel[:accountId]> or use --all.",
      );
    }

    const { parseBindingSpecs } = await import("./agents.bindings.js");
    const parsed = parseBindingSpecs({ agentId, specs, config: cfg });
    if (parsed.errors.length > 0) {
      throwExpectedCliError(parsed.errors.join("\n"));
    }
    const bindings = parsed.bindings;
    const { applyAgentBindings, removeAgentBindings } = await import("./agents.bindings.js");
    result = binding ? applyAgentBindings(cfg, bindings) : removeAgentBindings(cfg, bindings);
  }
  const changed =
    "added" in result
      ? result.added.length > 0 || result.updated.length > 0
      : result.removed.length > 0;
  if (changed) {
    await replaceConfigFile({
      sourceConfig: result.config,
      ...writeSnapshot,
      writeOptions:
        operation === "unbind"
          ? { ...writeSnapshot.writeOptions, allowConfigSizeDrop: true }
          : writeSnapshot.writeOptions,
    });
    if (!opts.json) {
      logConfigUpdated(runtime);
    }
  }

  const payload = {
    agentId,
    ...("added" in result
      ? {
          added: result.added.map(describeBinding),
          updated: result.updated.map(describeBinding),
          skipped: result.skipped.map(describeBinding),
        }
      : {
          removed: result.removed.map(describeBinding),
          missing: result.missing.map(describeBinding),
        }),
    conflicts: result.conflicts.map(describeBindingConflict),
  };
  if (opts.json) {
    writeRuntimeJson(runtime, payload);
    if (payload.conflicts.length > 0) {
      runtime.exit(1);
    }
    return;
  }
  if (removeAll && "removed" in payload) {
    runtime.log(
      payload.removed.length > 0
        ? terminalText`Removed ${payload.removed.length} binding(s) for "${agentId}".`
        : terminalText`No bindings to remove for agent "${agentId}".`,
    );
    return;
  }
  if (!changed) {
    runtime.log(binding ? "No new bindings added." : "No bindings removed.");
  }
  const sections =
    "added" in payload
      ? ([
          ["Added bindings:", payload.added],
          ["Updated bindings:", payload.updated],
          ["Already present:", payload.skipped],
        ] as const)
      : ([
          ["Removed bindings:", payload.removed],
          ["Not found:", payload.missing],
        ] as const);
  for (const [heading, descriptions] of sections) {
    if (descriptions.length > 0) {
      runtime.log(heading);
      for (const description of descriptions) {
        runtime.log(terminalText`- ${description}`);
      }
    }
  }
  if (payload.conflicts.length > 0) {
    runtime.error(
      binding
        ? "Skipped bindings already claimed by another agent:"
        : "Bindings are owned by another agent:",
    );
    for (const conflict of payload.conflicts) {
      runtime.error(terminalText`- ${conflict}`);
    }
    runtime.exit(1);
  }
}
