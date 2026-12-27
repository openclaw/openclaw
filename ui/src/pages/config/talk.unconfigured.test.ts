/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createTalkMutationHarness, realtimeModelPicker } from "./talk.test-support.tsx";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("asks for a provider instead of showing provider defaults", async () => {
  const harness = createTalkMutationHarness({ activeProvider: null, provider: null, model: null });
  await waitForSolid(() =>
    expect(
      [...harness.page.querySelectorAll("input")].filter(
        (input) => input.placeholder === t("talkPage.status.notReady"),
      ).length,
    ).toBe(2),
  );
});

it("keeps the curated model picker once a provider is active", async () => {
  const harness = createTalkMutationHarness({ provider: null, model: null });
  await waitForSolid(() => expect(realtimeModelPicker(harness.page)).not.toBeNull());
});
