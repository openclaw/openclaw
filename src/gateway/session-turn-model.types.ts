export type GatewayTurnModel = {
  provider: string;
  model: string;
  inherited?: true;
  channelSelection?: "primary" | "replacement";
};
