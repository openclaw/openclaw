import { clientRecoveryKitLines } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { downloadTextFile } from "../download.ts";
import { reserveExternalWindowForDeferredNavigation } from "../open-external-url.ts";
import type { OpenClawIdKit } from "./link.ts";

export type RecoveryKitDetails = {
  kit: Pick<OpenClawIdKit, "text" | "rootFingerprint">;
  hostname: string;
  owner: string | null;
  createdAt: Date;
  /** Present for v2 client recovery kits, whose file also names the account and claw. */
  subject?: { accountId: string; clawId: string };
};

function recoveryKitLines(details: RecoveryKitDetails): string[] {
  if (details.subject) {
    return clientRecoveryKitLines({
      ...details.subject,
      code: details.kit.text,
      kitId: details.kit.rootFingerprint,
      account: details.owner,
      hostname: details.hostname,
      createdAt: details.createdAt,
    });
  }
  return [
    "OpenClaw Recovery Kit",
    "",
    `Recovery code: ${details.kit.text}`,
    `Recovery kit ID: ${details.kit.rootFingerprint}`,
    ...(details.owner ? [`Owner: ${details.owner}`] : []),
    `Created: ${details.createdAt.toISOString().slice(0, 10)}`,
    `First claw: https://${details.hostname}`,
    "",
    "Anyone with this kit can control the claws it protects. Never share it or read it to anyone.",
  ];
}

/** v2 copies the whole kit so the address and kit ID travel with the code; v1 copies the code. */
export function recoveryKitCopyText(details: RecoveryKitDetails): string {
  return details.subject ? recoveryKitLines(details).join("\n") : details.kit.text;
}

export function downloadRecoveryKit(details: RecoveryKitDetails): void {
  const date = details.createdAt.toISOString().slice(0, 10);
  downloadTextFile(
    details.subject
      ? `${details.hostname}-recovery-${date}-${details.kit.rootFingerprint}.txt`
      : "openclaw-recovery-kit.txt",
    `${recoveryKitLines(details).join("\n")}\n`,
  );
}

export function printRecoveryKit(details: RecoveryKitDetails): boolean {
  const view = reserveExternalWindowForDeferredNavigation({ popup: true });
  if (!view) {
    return false;
  }
  const doc = view.document;
  doc.title = "OpenClaw Recovery Kit";
  const main = doc.createElement("main");
  main.style.cssText = "font: 14px/1.6 system-ui, sans-serif; padding: 32px; max-width: 560px";
  for (const line of recoveryKitLines(details)) {
    const paragraph = doc.createElement("p");
    paragraph.style.margin = "0 0 6px";
    paragraph.textContent = line || "\u00a0";
    main.append(paragraph);
  }
  doc.body.replaceChildren(main);
  view.focus();
  view.print();
  return true;
}
