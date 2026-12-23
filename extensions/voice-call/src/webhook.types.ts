export type WebhookResponsePayload = {
  statusCode: number;
  body: string;
  headers?: Record<string, string>;
  /** The body holds a one-time credential, so duplicate deliveries must not receive it. */
  singleUse?: boolean;
};
