export type GatewayTurnModel = {
  provider: string;
  model: string;
  inherited?: true;
  retainedOverride?: { provider: string; model: string };
  unsupportedChat?: true;
  replacedOverride?: true;
  probeFallback?: { provider: string; model: string };
  channelSelection?: { provider: string; model: string };
};
