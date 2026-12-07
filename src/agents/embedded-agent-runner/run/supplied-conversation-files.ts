import path from "node:path";
import { Check } from "typebox/value";
import type { MediaFact } from "../../../media/media-facts.js";
import type { AgentToolResultMiddlewareContext } from "../../../plugins/agent-tool-result-middleware-types.js";
import { classifyAgentToolSource } from "../../../plugins/tool-metadata.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { getToolDefinitionSource } from "../../agent-tool-definition-adapter.js";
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

type VisitFile = (path: string, text: string) => void;
export type ReadSuppliedFiles = (
  visit: VisitFile,
  parentToolCallId: string,
  signal?: AbortSignal,
) => Promise<boolean | undefined> | undefined;

/** Only explicit lists name workspace sources. Ordinary mentions, directories and globs do not. */
type SourceFiles = {
  workspace: string;
  workspaceInstructions: readonly EmbeddedContextFile[];
  userContent?: unknown;
  media?: readonly MediaFact[];
};

export function suppliedConversationFiles(params: SourceFiles): Map<string, string> {
  const files = new Map<string, string>();
  for (const fact of params.media ?? []) {
    const file = fact.path ?? (fact.url?.startsWith("media://inbound/") ? fact.url : undefined);
    if (
      file &&
      !fact.source &&
      !fact.unresolvedThisTurn &&
      (fact.contentType?.startsWith("text/") || /\.(?:md|txt)$/iu.test(fact.fileName ?? file))
    ) {
      files.set(file, fact.fileName || path.basename(file));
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
          files.set(path.resolve(params.workspace, name), name);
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
    const { applyToolResultMiddleware } = createAgentToolResultMiddlewareRunner(params.context);
    const read = async (
      args: { path: string; offset: number; cursor: number },
      file: ExactTextFile,
    ) => {
      const toolCallId = `${parentToolCallId}:read:${++sequence}`;
      const scope = { toolCallId, returnedFileText: false, file };
      let page: Extract<ReadToolDetails, { kind: "text" | "truncated" }> | undefined;
      const result = await exactTextRead.run(scope, () =>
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
              scope.returnedFileText &&
              Check(readToolOutputSchema, d) &&
              (d.kind === "text" || d.kind === "truncated")
                ? { ...d }
                : undefined;
            const shown = await applyToolResultMiddleware({
              toolCallId,
              toolName: "read",
              args,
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
            // The nested activity records the read outcome. Only the parent publishes excerpts.
            return { content: [], details: { status: page ? "ok" : "unavailable" } };
          },
        }),
      );
      return isToolResultError(result) ? undefined : page;
    };
    let remaining = 256 * 1024;
    let complete = true;
    for (const [file, label] of files) {
      if (!remaining) {
        return false;
      }
      // UTF-8 needs at most three bytes per UTF-16 code unit, plus a possible BOM.
      const source: ExactTextFile = { maxBytes: 3 * remaining + 3 };
      let text = "";
      let offset = 1;
      let cursor = 0;
      try {
        while (remaining > 0) {
          signal?.throwIfAborted();
          const page = await read({ path: file, offset, cursor }, source);
          if (!page) {
            complete = false;
            break;
          }
          const content = (offset > 1 && cursor === 0 ? "\n" : "") + page.content;
          const chunk = content.slice(0, remaining);
          text += chunk;
          remaining -= chunk.length;
          if (!remaining || page.kind === "text") {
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
      if (text) {
        visit(label, text);
      }
    }
    return complete;
  };
}
