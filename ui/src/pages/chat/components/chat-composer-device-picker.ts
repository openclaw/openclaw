import type { EnvironmentSummary } from "../../../../../packages/gateway-protocol/src/schema/environments.ts";
import { t } from "../../../i18n/index.ts";
import type { InlineSlashCompletion, SlashCommandDef } from "../../../lib/chat/commands.ts";
import { replaceSlashToken } from "./chat-composer-inline-slash.ts";
import type { SlashMenuHost } from "./chat-composer-slash-menu-state.ts";

export function createDevicePicker(environments: readonly EnvironmentSummary[]) {
  const names = environments.flatMap((env) =>
    env.id.startsWith("node:ssh:") &&
    env.label &&
    env.status === "available" &&
    env.capabilities?.includes("system.run")
      ? [env.label]
      : [],
  );
  if (!names.length) {
    return undefined;
  }
  const command = {
    key: "sshDevices",
    name: "devices",
    icon: "monitor",
    category: "tools",
    description: t("chat.commands.devicesDescription"),
    argOptions: names,
  } satisfies SlashCommandDef;
  const token = `/${command.name}`;
  return {
    command,
    begin(host: SlashMenuHost, completion: InlineSlashCompletion) {
      if (!host.getDraft().startsWith(token + " ", completion.start)) {
        replaceSlashToken(token, completion, host);
      }
      return { ...completion, query: command.name, end: completion.start + token.length };
    },
    insert(host: SlashMenuHost, completion: InlineSlashCompletion, name: string) {
      const nameStart = completion.start + token.length + 1;
      const editingName = completion.end > nameStart;
      const suffix = host.getDraft().slice(nameStart);
      const remainder = editingName ? suffix.toLowerCase() : suffix;
      let end = completion.end;
      for (const option of names) {
        if (
          nameStart + option.length > end &&
          remainder.startsWith(editingName ? option.toLowerCase() : option) &&
          !/^[\p{L}\p{N}_-]/u.test(remainder.slice(option.length))
        ) {
          end = nameStart + option.length;
        }
      }
      replaceSlashToken(t("chat.commands.sshMachine", { name }), { ...completion, end }, host);
    },
  };
}
