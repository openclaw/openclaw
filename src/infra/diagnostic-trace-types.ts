export type DiagnosticTraceContext = {
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly parentKind?: "local" | "http";
  readonly httpRequest?: true;
  readonly traceFlags?: string;
};
