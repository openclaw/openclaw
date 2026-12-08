import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Check } from "typebox/value";
import type { MediaFact } from "../../../media/media-facts.js";
import type { AgentToolResultMiddlewareContext } from "../../../plugins/agent-tool-result-middleware-types.js";
import { classifyAgentToolSource } from "../../../plugins/tool-metadata.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { getToolDefinitionSource } from "../../agent-tool-definition-adapter.js";
import { peekAdjustedParamsForToolCall } from "../../agent-tools.before-tool-call.state.js";
import { runWithToolExecutionValidation } from "../../agent-tools.execution-validation.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers/context-file.js";
import { createAgentToolResultMiddlewareRunner } from "../../harness/tool-result-middleware.js";
import type { AgentSession } from "../../sessions/index.js";
import { exactTextRead, type ExactTextFile } from "../../sessions/tools/read-page.js";
import type { ReadToolDetails } from "../../sessions/tools/tool-contracts.js";
import { readToolOutputSchema } from "../../sessions/tools/tool-schemas.js";
import { isToolResultError } from "../../tool-result-error.js";
import type {
  ToolSearchCatalogRef,
  ToolSearchCatalogToolExecutor,
} from "../../tool-search-types.js";
import { DEFAULT_AGENTS_FILENAME } from "../../workspace-bootstrap-policy.js";

type SuppliedFile = { path: string; attachment?: number };
type VisitFile = (file: SuppliedFile, text: string) => void;
export type ReadSuppliedFiles = (
  visit: VisitFile,
  parentToolCallId: string,
  signal?: AbortSignal,
) => Promise<boolean | undefined> | undefined;

type SourceFiles = {
  workspace: string;
  workspaceInstructions: readonly EmbeddedContextFile[];
  userContent?: unknown;
  media?: readonly MediaFact[];
};

export function suppliedConversationFiles(params: SourceFiles): Map<string, SuppliedFile> {
  const files = new Map<string, SuppliedFile>();
  const uploads = params.media?.filter((fact) => !fact.source) ?? [];
  for (const [index, fact] of uploads.entries()) {
    const file = fact.path ?? (fact.url?.startsWith("media://inbound/") ? fact.url : undefined);
    if (
      file &&
      !fact.unresolvedThisTurn &&
      (fact.contentType?.startsWith("text/") || /\.(?:md|txt)$/iu.test(fact.fileName ?? file))
    ) {
      files.set(file, {
        path: fact.fileName || path.basename(file),
        attachment: uploads.length > 1 ? index + 1 : undefined,
      });
    }
  }
  const instructions = params.workspaceInstructions.find(
    (f) => f.path === path.join(params.workspace, DEFAULT_AGENTS_FILENAME),
  )?.content;
  const userText = extractTextFromChatContent(params.userContent, {
    normalizeText: (s) => s,
    joinWith: "\n",
  });
  for (const [text, fromChat] of [
    [userText, true],
    [instructions, false],
  ] as const) {
    for (const line of text?.split(/\r?\n/u) ?? []) {
      const list =
        /(?:^|[.!?]\s+)(?:(?:supplied|available) )?conversation files:\s*(.+)$/iu.exec(line) ||
        (fromChat && /(?:^|[.!?]\s+)supplied files:\s*(.+)$/iu.exec(line)) ||
        (/\bsupplied conversation files\b/iu.test(line) &&
          /\bavailable files:\s*(.+)$/iu.exec(line));
      const paths = list && list[1];
      if (!paths) {
        continue;
      }
      const entries = paths
        .trim()
        .replace(/\.$/u, "")
        .matchAll(/\s*(?:`[^`]*`|"[^"]*"|'[^']*'|[^,\s`"'][^,]*)\s*(?:,|$)/guy);
      for (const [field] of entries) {
        const name = field
          .replace(/,$/u, "")
          .trim()
          .replace(/^([`"'])(.*)\1$/u, "$2")
          .replaceAll("\\", "/");
        if (
          /\.(?:txt|md)$/iu.test(name) &&
          !path.win32.isAbsolute(name) &&
          !/[:*?[\]]/u.test(name) &&
          !name.includes("\0") &&
          !name.split("/").includes("..")
        ) {
          files.set(path.resolve(params.workspace, name), { path: name });
        }
      }
    }
  }
  return files;
}

export function createSuppliedConversationFileReader(
  params: Pick<SourceFiles, "workspace" | "workspaceInstructions"> & {
    currentInput: () => Pick<SourceFiles, "userContent" | "media"> | undefined;
    session: Pick<AgentSession, "getActiveToolNames" | "getToolDefinition">;
    catalog?: ToolSearchCatalogRef;
    getExecutor: () => ToolSearchCatalogToolExecutor | undefined;
    context: AgentToolResultMiddlewareContext;
  },
): ReadSuppliedFiles {
  let sequence = 0;
  return async (visit, parentToolCallId, signal) => {
    const execute = params.getExecutor();
    const input = params.currentInput();
    if (!execute || !input) {
      return undefined;
    }
    const files = suppliedConversationFiles({ ...params, ...input });
    if (!files.size) {
      return undefined;
    }
    const direct = params.session.getActiveToolNames().includes("read")
      ? params.session.getToolDefinition("read")
      : undefined;
    const registered = direct && getToolDefinitionSource(direct);
    if (direct && (!registered || classifyAgentToolSource(registered).sourceName !== "core")) {
      return undefined;
    }
    const tool =
      direct ??
      params.catalog?.current?.entries.find(
        (e) => e.name === "read" && e.source === "openclaw" && e.sourceName === "core",
      )?.tool;
    if (!tool) {
      return undefined;
    }
    const middleware = createAgentToolResultMiddlewareRunner(params.context);
    const read = async (
      args: { path: string; offset: number; cursor: number },
      file: ExactTextFile,
    ) => {
      const toolCallId = `${parentToolCallId}:read:${++sequence}`;
      const scope = { toolCallId, returnedFileText: false, file };
      const { path: requestedPath, offset, cursor } = args;
      let executedArgs: Record<string, unknown> | undefined;
      const bindSelection = (finalInput: unknown) => {
        const adjusted = asOptionalRecord(finalInput);
        if (
          !adjusted ||
          adjusted.path !== requestedPath ||
          (adjusted.offset ?? 1) !== offset ||
          (adjusted.cursor ?? 0) !== cursor
        ) {
          throw new Error("The read no longer selects the supplied file and range.");
        }
        executedArgs = { ...adjusted };
      };
      let page: Extract<ReadToolDetails, { kind: "text" | "truncated" }> | undefined;
      const result = await exactTextRead.run(scope, () =>
        runWithToolExecutionValidation(toolCallId, bindSelection, () =>
          execute({
            tool,
            toolId: "openclaw:core:read",
            toolName: "read",
            source: "openclaw",
            sourceName: "core",
            toolCallId,
            parentToolCallId,
            signal,
            input: args,
            acceptResultBeforeProjection: async (raw) => {
              const d = raw.details;
              const source =
                executedArgs &&
                scope.returnedFileText &&
                Check(readToolOutputSchema, d) &&
                (d.kind === "text" || d.kind === "truncated")
                  ? { ...d }
                  : undefined;
              const shown = await middleware.applyToolResultMiddleware({
                toolCallId,
                toolName: "read",
                args:
                  executedArgs ??
                  asOptionalRecord(
                    structuredClone(
                      peekAdjustedParamsForToolCall(toolCallId, params.context.runId),
                    ),
                  ) ??
                  {},
                result: raw,
                isError: isToolResultError(raw),
              });
              if (
                source &&
                !isToolResultError(shown) &&
                !("isError" in shown && shown.isError === true) &&
                shown.content.some(
                  (block) => block.type === "text" && block.text.includes(source.content),
                )
              ) {
                page = source;
              }
              return { content: [], details: { status: page ? "ok" : "unavailable" } };
            },
          }),
        ),
      );
      return isToolResultError(result) ? undefined : page;
    };
    let remaining = 256 * 1024;
    let readsLeft = 64;
    let complete = true;
    for (const [file, citation] of files) {
      if (!remaining || !readsLeft) {
        return false;
      }
      const source: ExactTextFile = { maxBytes: 3 * remaining + 3 };
      let text = "";
      let partialLine = false;
      let offset = 1;
      let cursor = 0;
      try {
        while (remaining > 0) {
          signal?.throwIfAborted();
          readsLeft--;
          const page = await read({ path: file, offset, cursor }, source);
          if (!page) {
            complete = false;
            break;
          }
          const content = (offset > 1 && cursor === 0 ? "\n" : "") + page.content;
          const chunk = content.slice(0, remaining);
          text += chunk;
          remaining -= chunk.length;
          partialLine =
            chunk.length < content.length
              ? !chunk.endsWith("\n") && content[chunk.length] !== "\n"
              : page.kind === "truncated" && page.continuation.kind === "cursor";
          if (!remaining || !readsLeft || page.kind === "text") {
            complete &&= chunk.length === content.length && page.kind === "text";
            break;
          }
          const next = page.continuation;
          const nextCursor = next.kind === "cursor" ? next.cursor : 0;
          if (next.offset < offset || (next.offset === offset && nextCursor <= cursor)) {
            complete = false;
            break;
          }
          offset = next.offset;
          cursor = nextCursor;
        }
      } catch {
        signal?.throwIfAborted();
        complete = false;
      }
      if (partialLine) {
        text = text.slice(0, text.lastIndexOf("\n") + 1);
      }
      if (text) {
        visit(citation, text);
      }
    }
    return complete;
  };
}
