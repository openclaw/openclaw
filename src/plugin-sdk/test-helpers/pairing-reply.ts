import { expect } from "vitest";

export function extractPairingCode(text: string): string {
  const code = text.match(/Pairing code:\s*```[\r\n]+([A-Z2-9]{6,})/)?.[1];
  expect(code).toBeDefined();
  return code ?? "";
}

export function expectPairingReplyText(
  text: string,
  params: {
    channel: string;
    idLine: string;
    code?: string;
  },
): string {
  const code = params.code ?? extractPairingCode(text);
  expect(text).toContain(
    "OpenClaw: You need approval to continue.\nShare this pairing code privately with the bot owner.",
  );
  expect(text).toContain(params.idLine);
  expect(text).toContain("Pairing code:");
  expect(text).toContain(`\n\`\`\`\n${code}\n\`\`\`\n`);
  expect(text).toContain(
    "For the bot owner: Review the request in Settings → Channels → DM access requests, or approve DM access with:",
  );
  expect(text).toContain(`pairing approve ${params.channel} ${code}`);
  return code;
}
