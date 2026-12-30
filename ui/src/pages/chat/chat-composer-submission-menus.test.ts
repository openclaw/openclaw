/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { buildFallbackSlashCommands, replaceSlashCommands } from "../../lib/chat/commands.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import {
  getComposerTextarea,
  inputDraftAtEnd,
  renderChatInto,
  replaceSkillCommands,
} from "./chat-view.test-helpers.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(() => {
  onTestFinished(installChatComposerPickerDismissal(document));
  installTranscriptDomMocks();
});

afterEach(() => {
  resetChatViewState();
  replaceSlashCommands(buildFallbackSlashCommands());
  resetTranscriptTestDom();
});

function openSubmissionMenu(
  submit: (setDraft: (next: string) => void) => void | Promise<boolean | void>,
  menu = "slash",
) {
  let draft = "";
  const onDraftChange = (next: string) => {
    draft = next;
  };
  const container = createComposerContainer();
  const render = () =>
    renderChatInto(container, {
      draft,
      getDraft: () => draft,
      onDraftChange,
      onSend: () => submit(setDraft),
    });
  const setDraft = (next: string) => {
    draft = next;
    render();
  };
  render();
  const submittedDraft = menu === "skill" ? "Use $pro" : "/help";
  const selector = `.${menu}-menu`;
  inputDraftAtEnd(container, submittedDraft);
  return {
    container,
    submittedDraft,
    selector,
    readDraft: () => draft,
    ready: waitForSolid(() => expect(container.querySelector(selector)).not.toBeNull()),
    send: () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(),
  };
}

it.each([
  { menu: "slash", outcome: "accepted" },
  { menu: "skill", outcome: "accepted" },
  { menu: "slash", outcome: "retained" },
])("$menu menu follows the $outcome draft without pointer dismissal", async ({ menu, outcome }) => {
  const clears = outcome === "accepted";
  if (menu === "skill") {
    replaceSkillCommands({ key: "prose", description: "Draft polished prose." });
  }
  const onSend = vi.fn((setDraft: (next: string) => void) => {
    if (clears) {
      setDraft("");
    }
  });
  const { container, readDraft, submittedDraft, selector, ready, send } = openSubmissionMenu(
    onSend,
    menu,
  );
  await ready;
  send();
  flush();

  expect(onSend).toHaveBeenCalledOnce();
  expect(readDraft()).toBe(clears ? "" : submittedDraft);
  expect(getComposerTextarea(container).value).toBe(clears ? "" : submittedDraft);
  if (clears) {
    await waitForSolid(() => expect(container.querySelector(selector)).toBeNull());
  } else {
    expect(container.querySelector(selector)).not.toBeNull();
  }
});

it("settles a command menu after an accepted asynchronous clear", async () => {
  const admitted = createDeferred();
  const completion = createDeferred();
  const { container, ready, send } = openSubmissionMenu(async (setDraft) => {
    admitted.resolve();
    await completion.promise;
    setDraft("");
  });
  await ready;
  send();
  await admitted.promise;
  expect(getComposerTextarea(container).value).toBe("/help");
  completion.resolve();

  await waitForSolid(() => {
    expect(getComposerTextarea(container).value).toBe("");
    expect(container.querySelector(".slash-menu")).toBeNull();
  });
});

it("keeps a restored command menu after asynchronous submission failure", async () => {
  const failed = createDeferred();
  const { container, ready, send } = openSubmissionMenu(async (setDraft) => {
    setDraft("");
    await failed.promise;
    setDraft("/help");
    return false;
  });
  await ready;
  send();
  failed.resolve();

  await waitForSolid(() => {
    expect(getComposerTextarea(container).value).toBe("/help");
    expect(container.querySelector(".slash-menu")).not.toBeNull();
  });
});
