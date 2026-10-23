/** Doctor-only reader for the retired YAML-like heartbeat `tasks:` syntax. */

export type LegacyHeartbeatTask = {
  name: string;
  interval: string;
  prompt: string;
};

type LegacyHeartbeatTaskDocument = {
  hasTasksBlock: boolean;
  taskEntryCount: number;
  tasks: LegacyHeartbeatTask[];
  strippedContent: string;
};

type HeartbeatLine = {
  htmlCommentSource?: string;
  raw: string;
  source: string;
  visible: string;
};

function scanHeartbeatLine(raw: string, state: { inHtmlComment: boolean }) {
  let cursor = 0;
  let hasHtmlComment = state.inHtmlComment;
  let htmlCommentRaw = "";
  let visible = "";
  while (cursor < raw.length) {
    if (state.inHtmlComment) {
      const commentEnd = raw.indexOf("-->", cursor);
      if (commentEnd === -1) {
        htmlCommentRaw += raw.slice(cursor);
        return { hasHtmlComment, htmlCommentRaw, visible };
      }
      htmlCommentRaw += raw.slice(cursor, commentEnd + 3);
      state.inHtmlComment = false;
      cursor = commentEnd + 3;
      continue;
    }

    const commentStart = raw.indexOf("<!--", cursor);
    if (commentStart === -1) {
      const outside = raw.slice(cursor);
      visible += outside;
      htmlCommentRaw += outside.replace(/\S/g, "");
      return { hasHtmlComment, htmlCommentRaw, visible };
    }
    const outside = raw.slice(cursor, commentStart);
    visible += outside;
    htmlCommentRaw += outside.replace(/\S/g, "") + "<!--";
    hasHtmlComment = true;
    state.inHtmlComment = true;
    cursor = commentStart + 4;
  }
  return { hasHtmlComment, htmlCommentRaw, visible };
}

function tokenizeHeartbeatLines(content: string): HeartbeatLine[] {
  const state = { inHtmlComment: false };
  return (content.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []).filter(Boolean).map((source) => {
    const raw = source.replace(/(?:\r\n|\n|\r)$/, "");
    const scanned = scanHeartbeatLine(raw, state);
    const line: HeartbeatLine = {
      raw,
      source,
      visible: scanned.visible,
    };
    if (scanned.hasHtmlComment) {
      line.htmlCommentSource = scanned.htmlCommentRaw + source.slice(raw.length);
    }
    return line;
  });
}

function unquoteTaskValue(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

/**
 * Parses and marks removable task syntax in one pass. The same boundary decision
 * therefore owns both cron creation and the bytes Doctor may remove.
 */
export function analyzeLegacyHeartbeatTasks(content: string): LegacyHeartbeatTaskDocument {
  const lines = tokenizeHeartbeatLines(content);
  const removedLineIndexes = new Set<number>();
  const tasks: LegacyHeartbeatTask[] = [];
  let taskEntryCount = 0;
  let blockStart: number | undefined;
  let blockEntryCount = 0;
  let currentTask: Partial<LegacyHeartbeatTask> | undefined;
  let orphanEntryOpen = false;

  const finishCurrentTask = () => {
    if (currentTask?.name && currentTask.interval && currentTask.prompt) {
      tasks.push({
        name: currentTask.name,
        interval: currentTask.interval,
        prompt: currentTask.prompt,
      });
    }
    currentTask = undefined;
  };

  const finishBlock = (end: number) => {
    finishCurrentTask();
    if (blockStart !== undefined && taskEntryCount === blockEntryCount) {
      for (let index = blockStart; index < end; index++) {
        removedLineIndexes.delete(index);
      }
    }
    blockStart = undefined;
    orphanEntryOpen = false;
  };

  for (const [index, line] of lines.entries()) {
    const trimmed = line.visible.trim();

    // Every visible marker starts a new block, including a marker immediately
    // following another block with no intervening prose.
    if (trimmed === "tasks:") {
      finishBlock(index);
      blockStart = index;
      blockEntryCount = taskEntryCount;
      removedLineIndexes.add(index);
      continue;
    }
    if (blockStart === undefined) {
      continue;
    }

    if (!trimmed) {
      // Whitespace belongs to the task block. HTML comments are invisible to
      // the parser but remain user-authored scratch and must survive migration.
      if (!line.raw.trim()) {
        removedLineIndexes.add(index);
      }
      continue;
    }

    if (trimmed.startsWith("- name:")) {
      finishCurrentTask();
      orphanEntryOpen = false;
      taskEntryCount += 1;
      currentTask = { name: unquoteTaskValue(trimmed.slice("- name:".length)) };
      removedLineIndexes.add(index);
      continue;
    }

    const isIndented = line.visible.startsWith(" ") || line.visible.startsWith("\t");
    const field = trimmed.startsWith("interval:")
      ? "interval"
      : trimmed.startsWith("prompt:")
        ? "prompt"
        : undefined;
    if (isIndented && field) {
      if (currentTask) {
        currentTask[field] = unquoteTaskValue(trimmed.slice(field.length + 1));
      } else if (!orphanEntryOpen) {
        taskEntryCount += 1;
        orphanEntryOpen = true;
      }
      removedLineIndexes.add(index);
      continue;
    }

    // Any other visible non-empty line is surrounding scratch, even when it
    // is indented. It ends the block and is preserved byte-for-byte.
    finishBlock(index);
  }
  finishBlock(lines.length);

  return {
    hasTasksBlock: taskEntryCount > 0,
    taskEntryCount,
    tasks,
    strippedContent: lines
      .map((line, index) =>
        removedLineIndexes.has(index) ? (line.htmlCommentSource ?? "") : line.source,
      )
      .join(""),
  };
}
