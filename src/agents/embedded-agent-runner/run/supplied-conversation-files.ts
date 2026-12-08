import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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
import {
  exactTextRead,
  type ExactTextFile,
  type ExactTextRead,
} from "../../sessions/tools/read-page.js";
import type { ReadToolContinuation } from "../../sessions/tools/tool-contracts.js";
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
      const name = fact.fileName || path.basename(file);
      files.set(file, uploads.length > 1 ? { path: name, attachment: index + 1 } : { path: name });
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
        /(?:^|[.!?]\s+)(?:(?:supplied|available) )?conversation files:\s*(.+)$/iu.exec(line) ??
        (fromChat ? /(?:^|[.!?]\s+)supplied files:\s*(.+)$/iu.exec(line) : null) ??
        (/\bsupplied conversation files\b/iu.test(line)
          ? /\bavailable files:\s*(.+)$/iu.exec(line)
          : null);
      const paths = list?.[1];
      if (!paths) {
        continue;
      }
      const entries = paths
        .trim()
        .replace(/\.$/u, "")
        .matchAll(/\s*(?:`([^`]*)`|"([^"]*)"|'([^']*)'|([^,\s`"'][^,]*))\s*(?:,|$)/guy);
      for (const [, code, doubleQuoted, singleQuoted, bare = ""] of entries) {
        const name = (code ?? doubleQuoted ?? singleQuoted ?? bare.trim()).replaceAll("\\", "/");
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
      direct ?? params.catalog?.current?.entries.find((e) => e.id === "openclaw:core:read")?.tool;
    if (!tool) {
      return undefined;
    }
    const middleware = createAgentToolResultMiddlewareRunner(params.context);
    const read = async (
      args: { path: string; offset: number; cursor: number },
      file: ExactTextFile,
    ) => {
      const toolCallId = `${parentToolCallId}:read:${++sequence}`;
      const scope: ExactTextRead = { toolCallId, file };
      let executedArgs: Record<string, unknown> | undefined;
      const validate = (finalInput: unknown) => {
        const selected = asOptionalRecord(finalInput);
        if (
          selected?.path !== args.path ||
          (selected.offset ?? 1) !== args.offset ||
          (selected.cursor ?? 0) !== args.cursor
        ) {
          throw new Error("The read no longer selects the supplied file and range.");
        }
        executedArgs = { ...selected };
      };
      let page: ExactTextRead["page"];
      const result = await exactTextRead.run(scope, () =>
        runWithToolExecutionValidation(toolCallId, validate, () =>
          execute({
            tool,
            toolId: "openclaw:core:read",
            toolName: "read",
            source: "openclaw",
            sourceName: "core",
            toolCallId,
            parentToolCallId,
            signal,
            input: { ...args },
            acceptResultBeforeProjection: async (raw) => {
              const shown = await middleware.applyToolResultMiddleware({
                toolCallId,
                toolName: "read",
                result: raw,
                isError: isToolResultError(raw),
                args:
                  executedArgs ??
                  asOptionalRecord(
                    structuredClone(
                      peekAdjustedParamsForToolCall(toolCallId, params.context.runId),
                    ),
                  ) ??
                  {},
              });
              const source = scope.page;
              if (
                source &&
                executedArgs &&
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
    let reads = 0;
    let complete = true;
    for (const [filePath, citation] of files) {
      if (!remaining || reads === 64) {
        return false;
      }
      const file: ExactTextFile = { maxBytes: 3 * remaining + 3 };
      let text = "";
      let next: ReadToolContinuation | undefined;
      try {
        do {
          signal?.throwIfAborted();
          reads++;
          const page = await read(
            {
              path: filePath,
              offset: next?.offset ?? 1,
              cursor: next?.kind === "cursor" ? next.cursor : 0,
            },
            file,
          );
          if (!page) {
            complete = false;
            break;
          }
          text += (next?.kind === "line" ? "\n" : "") + page.content;
          next = page.continuation;
        } while (next && text.length < remaining && reads < 64);
      } catch {
        signal?.throwIfAborted();
        complete = false;
      }
      const prefix = text.slice(0, remaining);
      const cutLine =
        prefix.length < text.length
          ? !prefix.endsWith("\n") && text[prefix.length] !== "\n"
          : next?.kind === "cursor";
      const lines = cutLine ? prefix.slice(0, prefix.lastIndexOf("\n") + 1) : prefix;
      complete &&= !next && prefix.length === text.length;
      remaining -= prefix.length;
      if (lines) {
        visit(citation, lines);
      }
    }
    return complete;
  };
}
