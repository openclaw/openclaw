export type WebhookResponsePayload = {
  statusCode: number;
  body: string;
  headers?: Record<string, string>;
  replaySafe?: boolean;
};
