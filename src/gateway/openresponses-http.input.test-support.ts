function inputMessage(content: unknown[]) {
  return [{ type: "message", role: "user", content }];
}

export function buildUrlInputMessage(params: {
  kind: "input_file" | "input_image";
  url: string;
  text?: string;
}) {
  return inputMessage([
    { type: "input_text", text: params.text ?? "read this" },
    { type: params.kind, source: { type: "url", url: params.url } },
  ]);
}

export function buildFileInputMessage(text: string, filename: string, message?: string) {
  return inputMessage([
    ...(message === undefined ? [] : [{ type: "input_text", text: message }]),
    {
      type: "input_file",
      source: {
        type: "base64",
        media_type: "text/plain",
        data: Buffer.from(text).toString("base64"),
        filename,
      },
    },
  ]);
}

export function buildResponsesUrlPolicyConfig(maxUrlParts: number) {
  return {
    gateway: {
      http: {
        endpoints: {
          responses: {
            enabled: true,
            maxUrlParts,
            files: {
              allowUrl: true,
              urlAllowlist: ["cdn.example.com", "*.assets.example.com"],
            },
            images: { allowUrl: true, urlAllowlist: ["images.example.com"] },
          },
        },
      },
    },
  };
}
