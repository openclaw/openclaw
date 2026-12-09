import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enAssistantContext = {
  assistantPanel: {
    title: en.assistantPanel.title,
    home: en.assistantPanel.home,
    toggle: en.assistantPanel.toggle,
    go: en.assistantPanel.go,
    goToSession: en.assistantPanel.goToSession,
    close: en.assistantPanel.close,
    resize: en.assistantPanel.resize,
    dockBottom: en.assistantPanel.dockBottom,
    dockRight: en.assistantPanel.dockRight,
    expand: en.assistantPanel.expand,
    collapse: en.assistantPanel.collapse,
    context: "Working on: {context}",
    removeContext: "Remove work context",
    includeContext: "Include work context",
    selection: "Selected text",
    attachSelection: "Attach selected text",
    attachSelectionTooltip: "Attach selection",
    removeSelection: "Remove selected text",
  },
} satisfies TranslationMap;

export const registerAssistantContextEnglish = Object.assign(
  () => {
    Object.assign(en.assistantPanel, enAssistantContext.assistantPanel);
  },
  { catalog: enAssistantContext },
);
