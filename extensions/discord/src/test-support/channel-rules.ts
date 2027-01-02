import { toolPolicy } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";

type Facts = Pick<ChannelGroupContext, "groupId" | "groupParentId" | "groupChannel" | "groupSpace">;

const RULE_KEYS = ["café", "#café", "caf", "caf-thread", "2002", "3003"];
const RULES = [undefined, {}, { tools: { allow: ["exec"] } }, { tools: { deny: ["exec"] } }];

export function listToolDifferences(actual: Facts, message: Facts): string[] {
  const combinations = RULE_KEYS.reduce<Array<Record<string, object>>>(
    (previous, key) =>
      previous.flatMap((channels) =>
        RULES.map((rule) => (rule ? Object.assign({}, channels, { [key]: rule }) : channels)),
      ),
    [{}],
  );
  return combinations.flatMap((channels) =>
    [{ allow: ["*"] }, { deny: ["exec"] }].flatMap((tools) => {
      const cfg = { channels: { discord: { guilds: { g1: { tools, channels } } } } };
      const permitted = (facts: Facts) =>
        ["read", "exec"]
          .filter(
            toolPolicy.createToolPolicyMatcher(resolveDiscordGroupToolPolicy({ cfg, ...facts })),
          )
          .join(", ");
      return permitted(actual) === permitted(message) ? [] : [JSON.stringify({ tools, channels })];
    }),
  );
}
