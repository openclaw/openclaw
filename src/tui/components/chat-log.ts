import type { Component } from "@earendil-works/pi-tui";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentActivityItem as AgentItemEventData } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { tuiTheme as theme } from "../theme/theme.js";
import { sanitizeRenderableText } from "../tui-formatters.js";
import type { TuiImageSource } from "../tui-images.js";
import { BtwInlineMessage } from "./btw-inline-message.js";
import { MarkdownMessageComponent } from "./markdown-message.js";
import { TuiImageRenderer, type TuiImageRendererOptions } from "./message-images.js";
import { ToolExecutionComponent } from "./tool-execution.js";

export type ChatLogOperations = {
  [
    Method in
      | "addLiveUser"
      | "startTool"
      | "updateToolResult"
      | "addSystem"
      | "addPendingSystem"
      | "dismissPendingSystem"
      | "updateAssistant"
      | "finalizeAssistant"
      | "dropAssistant"
  ]: (...args: Parameters<ChatLog[Method]>) => void;
};

type RepeatableSystemMessage = {
  component: Container;
  textNode: Text;
  baseText: string;
  count: number;
};

type TrackedTool = {
  component: ToolExecutionComponent;
  runId?: string;
};

type SavedAssistantPrefix = {
  text: string;
  rows: Set<Component>;
  firstFrozen?: { row: MarkdownMessageComponent; text: string };
};

type TrackedAssistantRun = {
  streaming?: MarkdownMessageComponent;
  frozen: Set<MarkdownMessageComponent>;
  finalized: Set<MarkdownMessageComponent>;
  savedPrefix?: SavedAssistantPrefix;
  committedText?: string;
  latestText?: string;
};

function matchesSavedText(text: string, prefix: string): boolean {
  return (
    text === prefix || text.startsWith(prefix + "\n\n") || text.startsWith(prefix + "\r\n\r\n")
  );
}

function restoreFrozenPrefix(run: TrackedAssistantRun): boolean {
  const first = run.savedPrefix?.firstFrozen;
  if (!first || !run.frozen.has(first.row)) {
    return false;
  }
  first.row.setText(first.text);
  return true;
}

export class ChatLog extends Container {
  private readonly maxComponents: number;
  private readonly imageRenderer?: TuiImageRenderer;
  private failures = new Map<string, RepeatableSystemMessage>();
  private tools = new Map<string, TrackedTool>();
  private assistantRuns = new Map<string, TrackedAssistantRun>();
  private userComponents = new Map<string, MarkdownMessageComponent>();
  private pendingUsers = new Map<
    string,
    {
      component: MarkdownMessageComponent;
      text: string;
    }
  >();
  private pendingSystemNotices = new Map<string, Container>();
  private btwMessage: BtwInlineMessage | null = null;
  private toolsExpanded = false;
  private repeatableSystemMessage: RepeatableSystemMessage | null = null;

  constructor(
    maxComponents = 180,
    imageOptions?: TuiImageRendererOptions,
    private readonly screenReader = false,
  ) {
    super();
    this.maxComponents = Math.max(20, Math.floor(maxComponents));
    this.imageRenderer = imageOptions ? new TuiImageRenderer(imageOptions) : undefined;
  }

  override removeChild(component: Component) {
    if (
      component instanceof MarkdownMessageComponent ||
      component instanceof ToolExecutionComponent
    ) {
      component.dispose();
    }
    super.removeChild(component);
  }

  dispose() {
    this.imageRenderer?.dispose();
  }

  private pruneOverflow(protectedComponents?: ReadonlySet<Component>) {
    while (this.children.length > this.maxComponents) {
      const oldest = protectedComponents
        ? (this.children.find((component) => !protectedComponents.has(component)) ??
          this.children.find((component) => component instanceof ToolExecutionComponent))
        : this.children[0];
      if (!oldest) {
        return;
      }
      this.removeChild(oldest);
      for (const entries of [this.tools, this.pendingUsers, this.failures]) {
        for (const [id, entry] of entries) {
          if (entry.component === oldest) {
            entries.delete(id);
          }
        }
      }
      if (oldest instanceof MarkdownMessageComponent && oldest.role === "assistant") {
        for (const [runId, run] of this.assistantRuns.entries()) {
          if (run.streaming === oldest) {
            run.streaming = undefined;
          }
          if (run.savedPrefix?.rows.delete(oldest) && run.savedPrefix.rows.size === 0) {
            if (run.frozen.size) {
              restoreFrozenPrefix(run);
            } else if (run.streaming && run.latestText) {
              run.streaming.setText(run.latestText);
            } else {
              run.savedPrefix = undefined;
            }
          }
          run.frozen.delete(oldest);
          run.finalized.delete(oldest);
          this.releaseAssistantRunIfEmpty(runId, run);
        }
      }
      for (const entries of [this.userComponents, this.pendingSystemNotices]) {
        for (const [id, entry] of entries) {
          if (entry === oldest) {
            entries.delete(id);
          }
        }
      }
      if (this.btwMessage === oldest) {
        this.btwMessage = null;
      }
      if (this.repeatableSystemMessage?.component === oldest) {
        this.repeatableSystemMessage = null;
      }
    }
  }

  private append(component: Component) {
    this.addChild(component);
    this.pruneOverflow();
  }

  private appendNonSystem(component: Component) {
    this.repeatableSystemMessage = null;
    this.append(component);
  }

  clearAll() {
    this.dispose();
    this.clear();
    this.failures.clear();
    this.tools.clear();
    this.assistantRuns.clear();
    this.userComponents.clear();
    this.pendingUsers.clear();
    this.pendingSystemNotices.clear();
    this.btwMessage = null;
    this.repeatableSystemMessage = null;
  }

  clearTools() {
    for (const tool of this.tools.values()) {
      this.removeChild(tool.component);
    }
    this.tools.clear();
  }

  private formatSystemText(text: string, count = 1) {
    const sanitized = sanitizeRenderableText(text);
    const visible = sanitized.trim() || (text ? "(no output)" : "");
    const line = count > 1 ? `${visible} x${count}` : visible;
    return this.screenReader ? `System: ${line}` : theme.system(line);
  }

  private createSystemMessage(text: string): RepeatableSystemMessage {
    const entry = new Container();
    const textNode = new Text(this.formatSystemText(text), 1, 0);
    if (!this.screenReader) {
      entry.addChild(new Spacer(1));
    }
    entry.addChild(textNode);
    return {
      component: entry,
      textNode,
      baseText: text,
      count: 1,
    };
  }

  addSystem(text: string, opts?: { coalesceConsecutive?: boolean }) {
    if (
      opts?.coalesceConsecutive &&
      this.repeatableSystemMessage?.baseText === text &&
      this.children[this.children.length - 1] === this.repeatableSystemMessage.component
    ) {
      this.repeatableSystemMessage.count += 1;
      this.repeatableSystemMessage.textNode.setText(
        this.formatSystemText(text, this.repeatableSystemMessage.count),
      );
      return;
    }
    const message = this.createSystemMessage(text);
    this.append(message.component);
    this.repeatableSystemMessage = opts?.coalesceConsecutive ? message : null;
  }

  addFailure(text: string, runId?: string) {
    const message = this.createSystemMessage(text);
    this.appendNonSystem(message.component);
    if (runId) {
      this.failures.set(runId, message);
    }
  }

  showFailureHint(runId: string, hint?: string) {
    const failure = this.failures.get(runId);
    if (failure && hint && hint !== failure.baseText && hint !== "run aborted") {
      const detail = hint.replace(/^run error: /u, "");
      failure.textNode.setText(this.formatSystemText(`${failure.baseText} ${detail}`));
    }
    return Boolean(failure);
  }

  addPendingSystem(runId: string, text: string) {
    const existing = this.pendingSystemNotices.get(runId);
    if (existing) {
      this.removeChild(existing);
    }
    const message = this.createSystemMessage(text);
    this.pendingSystemNotices.set(runId, message.component);
    this.append(message.component);
  }

  dismissPendingSystem(runId: string) {
    const existing = this.pendingSystemNotices.get(runId);
    if (!existing) {
      return;
    }
    this.removeChild(existing);
    this.pendingSystemNotices.delete(runId);
  }

  addUser(text: string, options?: { messageId?: string; images?: readonly TuiImageSource[] }) {
    const previous = options?.messageId ? this.userComponents.get(options.messageId) : undefined;
    if (previous) {
      previous.setText(text);
      previous.setImages(options?.images ?? []);
      return previous;
    }
    const component = this.newMessage("user", text, false);
    component.setImages(options?.images ?? []);
    if (options?.messageId) {
      this.userComponents.set(options.messageId, component);
    }
    this.appendNonSystem(component);
    return component;
  }

  addLiveUser(
    text: string,
    options: {
      messageId: string;
      runId?: string;
      sendId?: string;
      images?: readonly TuiImageSource[];
    },
  ) {
    const existing = this.userComponents.get(options.messageId);
    if (existing) {
      return this.addUser(text, options);
    }

    const pending = options.sendId ? this.pendingUsers.get(options.sendId) : undefined;
    if (pending && options.sendId && pending.text === text) {
      pending.component.setText(text);
      pending.component.setImages(options.images ?? []);
      this.pendingUsers.delete(options.sendId);
      this.userComponents.set(options.messageId, pending.component);
      return pending.component;
    }

    const component = this.newMessage("user", text, false);
    component.setImages(options.images ?? []);
    this.userComponents.set(options.messageId, component);
    const protectedComponents = new Set<Component>([component]);
    if (options.runId) {
      const run = this.assistantRuns.get(options.runId);
      for (const segment of [...(run?.frozen ?? []), ...(run?.finalized ?? [])]) {
        protectedComponents.add(segment);
      }
      if (run?.streaming) {
        protectedComponents.add(run.streaming);
      }
      for (const tool of this.tools.values()) {
        if (tool.runId === options.runId) {
          protectedComponents.add(tool.component);
        }
      }
    }
    const firstRunComponentIndex = this.children.findIndex((entry) =>
      protectedComponents.has(entry),
    );
    if (firstRunComponentIndex >= 0) {
      const firstRunComponent = this.children[firstRunComponentIndex];
      this.repeatableSystemMessage = null;
      this.children.splice(firstRunComponentIndex, 0, component);
      const runId = options.runId;
      if (!(protectedComponents.size <= this.maxComponents)) {
        const streaming = runId ? this.assistantRuns.get(runId)?.streaming : undefined;
        const completedTools = new Set<ToolExecutionComponent>();
        for (const tool of this.tools.values()) {
          if (!tool.component.isActive) {
            completedTools.add(tool.component);
          }
        }
        const laterComponents = this.children.filter(
          (entry) => entry !== firstRunComponent && protectedComponents.has(entry),
        );
        const evictable =
          laterComponents.find(
            (entry) =>
              entry !== streaming &&
              entry instanceof MarkdownMessageComponent &&
              entry.role === "assistant",
          ) ??
          laterComponents.find(
            (entry) => entry instanceof ToolExecutionComponent && completedTools.has(entry),
          ) ??
          (streaming &&
          firstRunComponent instanceof MarkdownMessageComponent &&
          firstRunComponent.role === "assistant" &&
          firstRunComponent !== streaming
            ? firstRunComponent
            : undefined) ??
          (firstRunComponent instanceof ToolExecutionComponent &&
          completedTools.has(firstRunComponent)
            ? firstRunComponent
            : undefined) ??
          laterComponents.find((entry) => entry instanceof ToolExecutionComponent);
        if (evictable) {
          protectedComponents.delete(evictable);
        }
      }
      this.pruneOverflow(protectedComponents);
      return component;
    }
    this.appendNonSystem(component);
    return component;
  }

  addPendingUser(runId: string, text: string, options?: { images?: readonly TuiImageSource[] }) {
    const existing = this.pendingUsers.get(runId);
    if (existing) {
      existing.text = text;
      existing.component.setText(text);
      if (options?.images) {
        existing.component.setImages(options.images);
      }
      return existing.component;
    }
    const component = this.newMessage("user", text, false);
    if (options?.images?.length) {
      component.setImages(options.images);
    }
    this.pendingUsers.set(runId, { component, text });
    this.appendNonSystem(component);
    return component;
  }

  dropPendingUser(runId: string) {
    const existing = this.pendingUsers.get(runId);
    if (!existing) {
      return;
    }
    this.removeChild(existing.component);
    this.pendingUsers.delete(runId);
  }

  rekeyPendingUser(fromRunId: string, toRunId: string) {
    if (fromRunId === toRunId) {
      return;
    }
    const existing = this.pendingUsers.get(fromRunId);
    if (!existing) {
      return;
    }
    this.pendingUsers.delete(fromRunId);
    this.pendingUsers.set(toRunId, existing);
  }

  countPendingUsers() {
    return this.pendingUsers.size;
  }

  private newMessage(role: "user" | "assistant", text: string, streaming: boolean) {
    return new MarkdownMessageComponent(
      role,
      text,
      this.imageRenderer,
      this.screenReader ? { streaming } : undefined,
    );
  }

  private getAssistantRun(runId: string): TrackedAssistantRun {
    let run = this.assistantRuns.get(runId);
    if (!run) {
      run = {
        frozen: new Set(),
        finalized: new Set(),
      };
      this.assistantRuns.set(runId, run);
    }
    return run;
  }

  private releaseAssistantRunIfEmpty(runId: string, run: TrackedAssistantRun) {
    if (
      !run.streaming &&
      run.frozen.size === 0 &&
      run.finalized.size === 0 &&
      !run.savedPrefix &&
      run.committedText === undefined &&
      run.latestText === undefined
    ) {
      this.assistantRuns.delete(runId);
    }
  }

  private resolveSingleStreamingRunId(): string | undefined {
    let streamingRunId: string | undefined;
    for (const [runId, run] of this.assistantRuns) {
      if (!run.streaming) {
        continue;
      }
      if (streamingRunId !== undefined) {
        return undefined;
      }
      streamingRunId = runId;
    }
    return streamingRunId;
  }

  private resolveAssistantSegment(
    run: TrackedAssistantRun,
    text: string,
    appendWithoutText: boolean,
    followingRows = 0,
  ) {
    const saved = run.savedPrefix;
    const matched = saved && matchesSavedText(text, saved.text) ? saved : undefined;
    const committed = run.committedText;
    const continuation =
      committed && (saved ? matchesSavedText(text, committed) : text.startsWith(committed));
    if (committed && !continuation) {
      for (const component of run.frozen) {
        if (matched?.firstFrozen?.row === component) {
          matched.firstFrozen.text = matched.text;
          component.setText(matched.rows.size ? "" : matched.text);
        } else {
          this.removeChild(component);
          run.frozen.delete(component);
        }
      }
      if (run.streaming) {
        this.removeChild(run.streaming);
        run.streaming = undefined;
      }
      run.committedText = run.frozen.size ? matched?.text : undefined;
    }
    const prefix = run.committedText || (matched?.rows.size ? matched.text : undefined);
    if (!prefix) {
      return text;
    }
    const tail = text.slice(prefix.length).replace(/^(?:\r?\n)+/u, "");
    if (!saved?.rows.size) {
      return tail;
    }
    const rowChange = Number(tail.length > 0 || appendWithoutText) - Number(Boolean(run.streaming));
    const overflow = this.children.length + rowChange + followingRows - this.maxComponents;
    if (overflow <= 0 || this.children.slice(overflow).some((row) => saved.rows.has(row))) {
      return tail;
    }
    return restoreFrozenPrefix(run) ? tail : text;
  }

  reserveAssistantSlot(runId = "default") {
    if (!this.assistantRuns.get(runId)?.streaming) {
      this.updateAssistantSegment("", runId, true);
    }
  }

  restoreAssistantStream(runId: string, prefix: SavedAssistantPrefix, tail: string) {
    const rows = new Set(this.children.filter((row) => prefix.rows.has(row)));
    if (rows.size > 0) {
      this.getAssistantRun(runId).savedPrefix = { text: prefix.text, rows };
      if (tail) {
        this.updateAssistant(prefix.text + tail, runId);
      }
    } else if (tail) {
      this.updateAssistant(tail, runId);
    }
  }

  updateAssistant(text: string, runId = "default") {
    this.updateAssistantSegment(text, runId, false);
  }

  private updateAssistantSegment(text: string, runId: string, reserveEmpty: boolean) {
    const run = this.getAssistantRun(runId);
    run.latestText = text;
    const segmentText = this.resolveAssistantSegment(run, text, reserveEmpty);
    if (!reserveEmpty && run.savedPrefix && !matchesSavedText(text, run.savedPrefix.text)) {
      run.savedPrefix = undefined;
    }
    if (run.streaming) {
      run.streaming.setText(segmentText);
      return;
    }
    if (!reserveEmpty && !segmentText && run.committedText !== undefined) {
      return;
    }
    run.finalized.clear();
    const component = this.newMessage("assistant", segmentText, true);
    run.streaming = component;
    this.appendNonSystem(component);
  }

  finalizeAssistant(
    text: string,
    runId?: string,
    images: readonly TuiImageSource[] = [],
    options?: { followingRows: number },
  ) {
    const effectiveRunId = runId ?? "default";
    const run = this.getAssistantRun(effectiveRunId);
    const segmentText = this.resolveAssistantSegment(
      run,
      text,
      images.length > 0,
      options?.followingRows,
    );
    const existing = run.streaming;
    const finalized = new Set([...run.finalized, ...run.frozen]);
    let lastAssistant: MarkdownMessageComponent | undefined;
    run.frozen.clear();
    run.savedPrefix = undefined;
    run.committedText = undefined;
    run.latestText = undefined;
    if (segmentText || images.length > 0) {
      lastAssistant = existing ?? this.newMessage("assistant", segmentText, false);
      if (existing) {
        existing.setText(segmentText);
        existing.finish();
      } else {
        this.appendNonSystem(lastAssistant);
      }
    } else if (existing) {
      this.removeChild(existing);
    }
    run.streaming = undefined;

    if (lastAssistant) {
      lastAssistant.setImages(images);
      finalized.add(lastAssistant);
    }
    for (const segment of finalized) {
      if (!this.children.includes(segment)) {
        finalized.delete(segment);
      }
    }
    if (finalized.size > 0) {
      run.finalized = finalized;
      this.assistantRuns.set(effectiveRunId, run);
    }
    this.releaseAssistantRunIfEmpty(effectiveRunId, run);
    return lastAssistant;
  }

  finishAssistant(runId: string) {
    this.assistantRuns.get(runId)?.streaming?.finish();
  }

  dropAssistant(runId?: string) {
    const effectiveRunId = runId ?? "default";
    const run = this.assistantRuns.get(effectiveRunId);
    if (!run) {
      return;
    }
    for (const component of run.frozen) {
      this.removeChild(component);
    }
    if (run.streaming) {
      this.removeChild(run.streaming);
    }
    this.assistantRuns.delete(effectiveRunId);
  }

  retireAssistantDisplay(runId: string, text: string) {
    const run = this.assistantRuns.get(runId);
    if (!run) {
      return;
    }
    const segments = [
      ...new Set([...run.finalized, ...run.frozen, ...(run.streaming ? [run.streaming] : [])]),
    ];
    const last = segments.at(-1);
    for (const segment of segments) {
      segment.setText(segment === last ? text : "");
      segment.setImages([]);
    }
    run.savedPrefix = undefined;
    run.committedText = undefined;
    run.latestText = undefined;
  }

  showBtw(params: { question: string; text: string; isError?: boolean }) {
    if (this.btwMessage) {
      this.btwMessage.setResult(params);
      if (this.children[this.children.length - 1] !== this.btwMessage) {
        this.removeChild(this.btwMessage);
        this.appendNonSystem(this.btwMessage);
      }
      return this.btwMessage;
    }
    const component = new BtwInlineMessage(params);
    this.btwMessage = component;
    this.appendNonSystem(component);
    return component;
  }

  captureBtw() {
    const component = this.btwMessage;
    if (!component) {
      return undefined;
    }
    return () => {
      this.btwMessage = component;
      this.appendNonSystem(component);
    };
  }

  dismissBtw() {
    if (!this.btwMessage) {
      return;
    }
    this.removeChild(this.btwMessage);
    this.btwMessage = null;
  }

  hasVisibleBtw() {
    return this.btwMessage !== null;
  }

  startTool(
    toolCallId: string,
    toolName: string,
    args: unknown,
    runId?: string,
    activity?: AgentItemEventData | null,
  ) {
    const existing = this.tools.get(toolCallId);
    if (existing) {
      if (args !== undefined) {
        existing.component.setArgs(args);
      }
      if (activity !== undefined) {
        existing.component.setActivity(activity);
      }
      return existing.component;
    }
    const owningRunId = runId ?? this.resolveSingleStreamingRunId();
    for (const run of this.assistantRuns.values()) {
      if (!run.streaming) {
        continue;
      }
      run.streaming.finish();
      if (run.savedPrefix && !run.frozen.size && run.latestText) {
        run.savedPrefix.firstFrozen = { row: run.streaming, text: run.latestText };
      }
      run.frozen.add(run.streaming);
      run.committedText = run.latestText ?? "";
      run.streaming = undefined;
    }
    const component = new ToolExecutionComponent(
      toolName,
      args,
      this.imageRenderer,
      this.screenReader,
    );
    if (activity !== undefined) {
      component.setActivity(activity);
    }
    component.setExpanded(this.toolsExpanded);
    this.tools.set(toolCallId, { component, runId: owningRunId });
    this.appendNonSystem(component);
    return component;
  }

  updateToolResult(
    toolCallId: string,
    result: unknown,
    opts?: { isError?: boolean; partial?: boolean },
  ) {
    this.tools.get(toolCallId)?.component.setResult(result as Record<string, unknown>, opts);
  }

  setToolsExpanded(expanded: boolean) {
    this.toolsExpanded = expanded;
    for (const tool of this.tools.values()) {
      tool.component.setExpanded(expanded);
    }
  }
}
