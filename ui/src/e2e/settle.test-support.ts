import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import { getControlUiContextHandle } from "../test-helpers/control-ui-e2e-context.ts";

type SettledFormControl = { locator: Locator } & ({ value: string } | { checked: boolean });

async function waitForStableValue<T>(page: Page, read: () => Promise<T>, expected: T) {
  await expect.poll(read).toEqual(expected);
  await page.evaluate(() => new Promise<number>(requestAnimationFrame));
  await expect.poll(read).toEqual(expected);
}

export async function waitForSettledFormControls(
  page: Page,
  fields: readonly SettledFormControl[],
) {
  const expected = fields.map((control) => ("value" in control ? control.value : control.checked));
  const readControls = () =>
    Promise.all(
      fields.map((control) =>
        "value" in control ? control.locator.inputValue() : control.locator.isChecked(),
      ),
    );
  await waitForStableValue(page, readControls, expected);
}

export async function waitForChatMenuWarmup(page: Page): Promise<void> {
  await page
    .locator('link[rel="modulepreload"][href*="/new-session-page-entry-"]')
    .waitFor({ state: "attached" });
}

type CommittedStateArgs = Record<string, boolean | null | number | string>;

export async function waitForCommittedState<Arg>(
  page: Page,
  probe: Parameters<typeof page.evaluate<boolean, Arg>>[0],
  arg: Arg,
): Promise<void> {
  await waitForStableValue(page, () => page.evaluate(probe, arg), true);
}

type DraftProbe = {
  context: {
    gateway: {
      connection: { gatewayUrl: string };
      snapshot: { client: { recoveryScope?: string } | null };
    };
  };
  expected: CommittedStateArgs;
};

export async function readComposerDraftStatus({ context, expected }: DraftProbe) {
  const gateway = context.gateway;
  const recoveryScope = gateway?.snapshot.client?.recoveryScope;
  const dbName = "openclaw-control-ui";
  if (!recoveryScope) {
    return "missing recovery scope";
  }
  if (!(await indexedDB.databases()).some((db) => db.name === dbName)) {
    return "missing draft database";
  }
  const gatewayOwner = gateway.connection.gatewayUrl.trim() || "default";
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.addEventListener("success", () => resolve(request.result), { once: true });
    const fail = () => reject(request.error ?? new Error("IndexedDB open failed"));
    request.addEventListener("error", fail, { once: true });
  });
  try {
    type Draft = {
      revision: number;
      text: string;
      permissionMode?: string;
      replyTarget?: { sourceMessageId?: string };
      attachments: { fileName?: string; selectionAnnotation?: { comment: string } }[];
    };
    const key = JSON.stringify([gatewayOwner, recoveryScope, expected.scopeKey]);
    const draft = await new Promise<Draft | undefined>((resolve, reject) => {
      const transaction = database.transaction("composerDrafts", "readonly");
      const store = transaction.objectStore("composerDrafts");
      const request = store.get(key) as IDBRequest<Draft | undefined>;
      transaction.addEventListener("complete", () => resolve(request.result), { once: true });
      const fail = () => reject(transaction.error ?? new Error("IndexedDB read failed or aborted"));
      transaction.addEventListener("abort", fail, { once: true });
      transaction.addEventListener("error", fail, { once: true });
    });
    if (!draft) {
      return "missing draft";
    }
    if (!Number.isSafeInteger(draft.revision) || draft.revision < 0) {
      return "invalid draft revision";
    }
    if (expected.permissionMode !== undefined && draft.permissionMode !== expected.permissionMode) {
      return "permission mode differs";
    }
    if (
      expected.replySourceMessageId !== undefined &&
      (draft.replyTarget?.sourceMessageId ?? null) !== expected.replySourceMessageId
    ) {
      return "reply target differs";
    }
    if (draft.text !== (expected.text ?? "")) {
      return "draft text differs";
    }
    if (draft.attachments.length !== (expected.text === null ? 0 : expected.attachmentCount)) {
      return "attachment count differs";
    }
    if (expected.text === null) {
      return "committed";
    }
    if (
      expected.attachmentNames !== null &&
      JSON.stringify(draft.attachments.map((a) => a.fileName)) !== expected.attachmentNames
    ) {
      return "attachment names differ";
    }
    if (
      expected.annotationComments !== null &&
      JSON.stringify(draft.attachments.map((a) => a.selectionAnnotation?.comment ?? null)) !==
        expected.annotationComments
    ) {
      return "annotation comments differ";
    }
    return "committed";
  } finally {
    database.close();
  }
}

export async function waitForCommittedComposerDraft(
  page: Page,
  scopeKey: string,
  text: string | null,
  attachments: number | readonly string[],
  annotationComments?: readonly (string | null)[],
  replySourceMessageId?: string | null,
  permissionMode?: string,
): Promise<void> {
  const context = await getControlUiContextHandle(page);
  try {
    const probe = {
      context,
      expected: {
        scopeKey,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        text,
        attachmentCount: typeof attachments === "number" ? attachments : attachments.length,
        attachmentNames: typeof attachments === "number" ? null : JSON.stringify(attachments),
        annotationComments: annotationComments ? JSON.stringify(annotationComments) : null,
        ...(replySourceMessageId !== undefined ? { replySourceMessageId } : {}),
      },
    };
    await waitForStableValue(
      page,
      () => page.evaluate(readComposerDraftStatus, probe),
      "committed",
    );
  } finally {
    await context.dispose();
  }
}
