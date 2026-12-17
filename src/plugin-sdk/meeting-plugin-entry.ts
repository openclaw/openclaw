import { getRootOptionAwareCommandPath } from "../infra/cli-root-options.js";
import type { OpenClawPluginApi } from "../plugins/plugin-api.types.js";

export { registerMeetingPluginRuntime } from "../meeting-bot/plugin-registration.js";
export { callMeetingToolGateway } from "../meeting-bot/tool-gateway.js";
export type {
  BrowserMeetingMode,
  BrowserMeetingPluginTypes,
  BrowserMeetingTransport,
} from "../meeting-bot/platform-adapter.js";

export function createSubcommandCliMetadata<
  const TId extends string,
  const TName extends string,
  const TDescription extends string,
  const TCommandName extends string,
  const TCommandDescription extends string,
>(params: {
  id: TId;
  name: TName;
  description: TDescription;
  commandName: TCommandName;
  commandDescription: TCommandDescription;
}) {
  const descriptor = {
    name: params.commandName,
    description: params.commandDescription,
    hasSubcommands: true as const,
    machineOutput: ({ argv }: { argv: readonly string[] }) =>
      getRootOptionAwareCommandPath(argv, 2).length === 2,
  };
  return {
    id: params.id,
    name: params.name,
    description: params.description,
    descriptor,
    register(api: OpenClawPluginApi) {
      api.registerCli(() => {}, { descriptors: [descriptor] });
    },
  };
}
