import { expect, it, vi } from "vitest";
import { createSessionCapabilityFixture } from "../pages/chat/chat-session-capability.test-support.ts";
import { createSessionWorkspaceHost } from "../pages/chat/components/chat-session-workspace-host.test-support.ts";
import { workspaceFile } from "../pages/chat/components/chat-session-workspace.test-support.ts";
import { useLazyEnglishTest } from "./lazy-english.test-support.ts";

const loadI18n = useLazyEnglishTest();

it("checks transcript file links without loading preview English until a file opens", async ({
  onTestFinished,
}) => {
  const loaded = vi.fn();
  vi.doMock(
    import("../pages/chat/components/chat-session-workspace-content.runtime.ts"),
    (original) => {
      loaded();
      return original();
    },
  );
  onTestFinished(() => {
    vi.doUnmock("../pages/chat/components/chat-session-workspace-content.runtime.ts");
  });
  const { manager } = await loadI18n();
  const { sessionWorkspaceFileLinkProps, openSessionWorkspaceFile } =
    await import("../pages/chat/components/chat-session-workspace.ts");
  const path = "reports/data.bin";
  const statFiles = vi.fn(async () => null);
  const state = createSessionWorkspaceHost({
    sessions: createSessionCapabilityFixture({
      statFiles,
      getFile: async (sessionKey) => ({
        sessionKey,
        file: workspaceFile(path, { previewKind: "unsupported" }),
      }),
    }),
  });
  const link = document.createElement("a");
  link.dataset.filePath = path;
  sessionWorkspaceFileLinkProps(state, null, undefined).onWorkspaceFileLinks([link]);
  await vi.waitFor(() => expect(statFiles).toHaveBeenCalledOnce());
  expect(loaded).not.toHaveBeenCalled();

  await openSessionWorkspaceFile(state, { path });
  expect(loaded).toHaveBeenCalledOnce();
  expect(manager.t("chat.detailPanel.filePreviewPath", { path })).toBe("- Path: reports/data.bin");
});

it.each([
  { surface: "skill hovercard", load: () => import("../components/skill-file-hovercard.tsx") },
  { surface: "file draft", load: () => import("../pages/chat/components/chat-file-drafts.ts") },
  { surface: "embedded panel", load: () => import("../pages/chat/chat-pane-embedded-panels.ts") },
])("defers preview controls when the $surface loads", async ({ load }) => {
  const { manager } = await loadI18n();
  expect(manager.t("filePreview.label")).toBe("Support files");
  expect(manager.t("filePreview.listLabel")).toBe("filePreview.listLabel");
  expect(manager.t("chat.detailPanel.reloadBlocked")).toBe("chat.detailPanel.reloadBlocked");

  await manager.setLocale("de");
  const define = customElements.define.bind(customElements);
  const registration = vi
    .spyOn(customElements, "define")
    .mockImplementation((name, constructor, options) => {
      if (!customElements.get(name)) {
        define(name, constructor, options);
      }
    });
  try {
    await load();
    expect(manager.t("filePreview.skill.title")).toBe("Skill file preview");
    expect(manager.t("chat.detailPanel.draftRecovery.review")).toBe("Review file drafts");
    expect(manager.t("filePreview.listLabel")).toBe("filePreview.listLabel");
    expect(manager.t("chat.detailPanel.copyContents")).toBe("chat.detailPanel.copyContents");
    await import("../components/file-preview-modal.tsx");
    await import("../pages/chat/components/chat-session-workspace.ts");
  } finally {
    registration.mockRestore();
  }

  expect(manager.t("common.health")).toBe("Gesundheit");
  expect(manager.t("filePreview.label")).toBe("Support files");
  expect(manager.t("filePreview.listLabel")).toBe("Files");
  expect(manager.t("filePreview.fileCount", { count: "2" })).toBe("2 files");
  expect(manager.t("chat.detailPanel.reloadBlocked")).toBe(
    "This page can’t reload while you have unsaved file edits. Select Review file drafts.",
  );
  expect(manager.t("chat.detailPanel.copyContents")).toBe("Copy file contents");
  expect(manager.t("chat.detailPanel.draftRecovery.keep")).toBe("Keep drafts");
});
