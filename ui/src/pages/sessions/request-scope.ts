import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";

export type SessionsPageRequestScope = {
  epoch: number;
  allowDeferred?: boolean;
  signal: AbortSignal;
  context: ApplicationContext;
  gateway: ApplicationContext["gateway"];
  sessions: ApplicationContext["sessions"];
  client: GatewayBrowserClient;
};
