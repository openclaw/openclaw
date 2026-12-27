export {
  FLAG_TERMINATOR,
  consumeRootOptionToken,
  consumeRootCommandOptionToken,
  consumeKnownOptionToken,
  getRootOptionAwareCommandPath,
  getCommandPositionalsWithRootOptions,
  getCommandArgsWithRootOptions,
  getAgentSubcommand,
  isAgentExecCommandArgv,
  isUpdateCommandArgv,
  isValueToken,
  rewriteUpdateFlagArgv,
} from "../../cli-root-options.mjs";
