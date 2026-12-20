export type GatewayTurnModel = {
  provider: string;
  model: string;
  inherited?: true;
  replacedOverride?: true;
  probeFallback?: { provider: string; model: string };
  channelSelection?: "primary" | "replacement";
};
