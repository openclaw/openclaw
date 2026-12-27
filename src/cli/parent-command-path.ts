import {
  getCommandPositionalsWithRootOptions,
  getAgentSubcommand,
  getRootOptionAwareCommandPath,
} from "../infra/cli-root-options.js";
import { UPDATE_OPTION_SPECS } from "./update-option-specs.js";

export const MODELS_PARENT_BOOLEAN_FLAGS = ["--json", "--status-json", "--status-plain"];
export const MODELS_PARENT_VALUE_FLAGS = ["--agent"];
const UPDATE_PARENT_BOOLEAN_FLAGS = UPDATE_OPTION_SPECS.filter(
  ([flags]) => !flags.includes("<"),
).map(([flags]) => flags);
const UPDATE_PARENT_VALUE_FLAGS = UPDATE_OPTION_SPECS.filter(([flags]) => flags.includes("<")).map(
  ([flags]) => flags.slice(0, flags.indexOf(" ")),
);

type ParentCommandFlags = readonly [booleanFlags: readonly string[], valueFlags: readonly string[]];

const PARENT_COMMAND_FLAGS: ReadonlyMap<string, ParentCommandFlags> = new Map([
  ["models", [MODELS_PARENT_BOOLEAN_FLAGS, MODELS_PARENT_VALUE_FLAGS]],
  ["config", [[], ["--section"]]],
  ["skills", [["--json"], ["--agent"]]],
  ["channels", [[], ["--agent"]]],
  ["update", [UPDATE_PARENT_BOOLEAN_FLAGS, UPDATE_PARENT_VALUE_FLAGS]],
]);

export function resolveCliParentCommandPath(
  argv: readonly string[],
  expectedParent?: "models" | "config" | "skills",
): string[] | null {
  const [command] = getRootOptionAwareCommandPath(argv, 1);
  if (!command || (expectedParent && command !== expectedParent)) {
    return null;
  }
  if (command === "agent") {
    const child = getAgentSubcommand(argv);
    return child ? [command, child] : [command];
  }
  const flags = PARENT_COMMAND_FLAGS.get(command);
  if (!flags) {
    return null;
  }
  const [booleanFlags, valueFlags] = flags;
  const child = getCommandPositionalsWithRootOptions(argv, {
    commandPath: [command],
    booleanFlags,
    valueFlags,
    maxPositionals: 1,
    mode: "command-path",
  })?.[0];
  return child ? [command, child] : [command];
}
