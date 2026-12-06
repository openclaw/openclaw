import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { prepareDispatchArguments } from "../../packages/agent-core/src/dispatch-call.js";
import {
  getInternalToolRepeatArguments,
  internalToolRepeatArguments,
} from "../../packages/agent-core/src/internal-hooks.js";
import { isGatewayToolPolicyControl } from "./agent-tool-metadata.js";
import { hasGatewayToolPolicyGate } from "./execution-authority.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";
import type { AnyAgentTool } from "./tools/common.js";

/** Only the public dispatcher may borrow its target's private repeat projection. */
export function bindDispatchRepeatArguments(
  dispatcher: AnyAgentTool,
  catalogRef: ToolSearchCatalogRef,
) {
  if (
    !isGatewayToolPolicyControl(dispatcher) ||
    dispatcher.prepareArguments !== prepareDispatchArguments
  ) {
    return;
  }
  Object.assign(dispatcher, {
    [internalToolRepeatArguments](args: Record<string, unknown>) {
      // Stay in the standard, already nested call shape. Repaired, flattened and dotted
      // input is not an interchangeable spelling: keep its exact key and validation behavior.
      // The direct dispatcher accepts selector aliases, but model calls require a string id.
      const id = isRecord(args) && typeof args.id === "string" ? args.id.trim() : undefined;
      if (!id) {
        return args;
      }
      const field = args.args === undefined ? "input" : "args";
      const nested = args[field];
      if (
        !isRecord(nested) ||
        typeof nested.command !== "string" ||
        Object.keys(args).some((key) => key.startsWith("args."))
      ) {
        return args;
      }
      // Client appends, restrictions, replacements and teardown can all change a bare name's
      // meaning after compaction. Consult callable entries, not cached descriptors or aliases.
      const entries = catalogRef.current?.entries;
      const exact = entries?.find((entry) => entry.id === id);
      const named = !exact && entries?.filter((entry) => entry.name === id);
      const entry =
        exact ?? (named && named.length === 1 && !named[0]?.requiresExactId ? named[0] : undefined);
      if (entry?.source !== "openclaw" || entry.sourceName !== "core" || entry.name !== "exec") {
        return args;
      }
      const project = getInternalToolRepeatArguments(entry.tool);
      if (!project || hasGatewayToolPolicyGate(dispatcher.name)) {
        return args;
      }
      const projected = project(nested);
      return projected === nested ? args : { ...args, [field]: projected };
    },
  });
}
