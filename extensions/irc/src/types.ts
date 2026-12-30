import type { BaseProbeResult } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { IrcAccountConfigInput } from "./config-schema.js";

type IrcConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["irc"]>;
type IrcConfigExtension = Pick<IrcAccountConfigInput, "dangerouslyAllowNameMatching">;

export type IrcAccountConfig = NonNullable<IrcConfig["accounts"]>[string] & IrcConfigExtension;
export type IrcChannelConfig = NonNullable<IrcAccountConfig["groups"]>[string];
export type IrcNickServConfig = NonNullable<IrcAccountConfig["nickserv"]>;

export type CoreConfig = OpenClawConfig & {
  channels?: {
    irc?: IrcConfigExtension & {
      accounts?: Record<string, IrcAccountConfig>;
    };
  };
};

export type IrcInboundMessage = {
  messageId: string;
  target: string;
  rawTarget?: string;
  senderNick: string;
  senderUser?: string;
  senderHost?: string;
  text: string;
  timestamp: number;
  isGroup: boolean;
};

export type IrcProbe = BaseProbeResult<string> & {
  host: string;
  port: number;
  tls: boolean;
  nick: string;
  latencyMs?: number;
};
