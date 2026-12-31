import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { registerFilePreviewEnglish } from "./en-file-preview.ts";
import { en } from "./en.ts";

const {
  chat: { detailPanel },
  filePreview,
} = registerFilePreviewEnglish.catalog;
const catalog = {
  chat: {
    detailPanel: {
      filePreviewUnavailable:
        "This file can’t be previewed here. Choose Download file to save a copy.",
      filePreviewPath: "- Path: {path}",
      filePreviewType: "- Type: {type}",
      filePreviewSize: "- Size: {size}",
      filePreviewUpdated: "- Updated: {date}",
      sameOrigin: detailPanel.sameOrigin,
      invalidUrl: detailPanel.invalidUrl,
      close: "Close sidebar",
      copyPath: "Copy path",
      copyRelativePath: "Copy relative path",
      downloadToView: "Download this file to view it on your device.",
      discard: "Discard",
      discardBody: "If you discard them, they’re lost.",
      editFile: "Edit file",
      downloadFile: "Download file",
      downloading: "Downloading…",
      downloadFailed: "Couldn’t download this file. Try again. {error}",
      searchInFile: "Search in file",
      showInFiles: "Show in files",
      toggleTree: "Toggle file tree",
      unavailable: detailPanel.unavailable,
      attachmentOffline: detailPanel.attachmentOffline,
      attachmentUnavailable: detailPanel.attachmentUnavailable,
      outsideSessionBoundary: detailPanel.outsideSessionBoundary,
      assetsUnavailable:
        "Linked files missing from Preview: {count}. Switch to Source to see the HTML.",
      cspPreviewUnsupported:
        "Preview can’t load this file’s linked resources with its current setup. Switch to Source to see the HTML.",
      previousMatch: "Previous match",
      nextMatch: "Next match",
      overwrite: "Overwrite",
      viewRawText: "View raw text",
      viewSource: "Source",
      preview: "Preview",
      highlightedSource: "Highlighted source",
      plainSource: "Plain source",
      readingMode: "Reading mode",
      syntaxHighlighting: "Syntax highlighting",
      wrapLines: "Wrap lines",
      attachToSession: "Attach to session",
      fileActions: "File actions",
      moreFileActions: "More file actions",
      openInEditor: "Open in editor",
      renderedMarkdown: "Rendered Markdown",
      renderedMarkdownHint: "Sanitized rich-text preview for quick reading.",
      noPreviewableMarkdown: "No Markdown preview available.",
      noContent: "No content available",
      copyContents: "Copy file contents",
      fileChanged: "The saved file changed. Your unsaved edits are still here.",
      renderPreview: "Render preview",
      imagePreview: "Image preview",
      file: "File",
      markdownPreview: "Markdown preview",
      toolDetails: "Tool details",
      reloadFailed: "Couldn’t reload the file. Try again.",
      reloadBlocked: detailPanel.reloadBlocked,
      draftRecovery: {
        ...detailPanel.draftRecovery,
        description:
          "Copy or download unsaved edits before discarding them. This only changes drafts in this tab, not files on disk. Then try refreshing again.",
        copy: "Copy {name}",
        download: "Download {name}",
        discard: "Discard {name}",
        keep: "Keep drafts",
        changed: "These edits changed. Close this dialog and review the drafts again.",
        copyFailed: "Couldn’t copy the edits. Select the text or download the draft instead.",
      },
      overwriteLoadFailed: "Couldn’t load the latest file. Try overwriting again.",
    },
  },
  filePreview: {
    skill: filePreview.skill,
    listLabel: "Files",
    searchPlaceholder: "Search files…",
    readOnly: "read-only",
    emptyTitle: "No files match your search.",
    emptySubtitle: "Try another file name or content search.",
    copyFile: filePreview.copyFile,
    fileCount: "{count} files",
    filteredFileCount: "{count}/{total} files",
    noMatches: "No files match your search.",
    navigate: "navigate",
    kind: {
      text: "Text",
      shell: "Shell",
      file: "File",
    },
  },
} satisfies TranslationMap;

export const registerFilePreviewOptionalEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
