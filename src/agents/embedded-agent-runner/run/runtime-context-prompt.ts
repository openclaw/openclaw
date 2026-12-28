import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { lstatIfExists } from "../../../infra/path-existence.js";
import {
  setRuntimeContextDataRanges,
  type RuntimeContextDataRange,
  type UserMessage,
} from "../../../llm/types.js";
import {
  isOpenClawSystemUpdateMessage,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  STEERING_RUNTIME_CONTEXT,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
  RUNTIME_EVENT_USER_PROMPT,
  projectRuntimeContextFragments,
  type CurrentInboundPromptContext,
  type SteeringInboundContext,
  type RuntimeContextFragment,
} from "../../internal-runtime-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { SandboxContext } from "../../sandbox/types.js";

export type RuntimeContextCustomMessage = {
  role: "custom";
  customType: string;
  content: string;
  display: false;
  details:
    | {
        source: "openclaw-runtime-context";
        runtimeContextCarrier: true;
        beforeUserIdempotencyKey?: string;
        fragments?: RuntimeContextFragment[];
      }
    | {
        kind: "prompt-update" | "runtime-context";
        turnScoped: boolean;
        replay?: "append";
        fragments?: never;
        dataRanges?: RuntimeContextDataRange[];
      };
  timestamp: number;
};

export function appendCurrentInboundContext(
  context: CurrentInboundPromptContext | undefined,
  fragments: RuntimeContextFragment[],
  legacyText = fragments.map((fragment) => fragment.text).join("\n\n"),
): CurrentInboundPromptContext {
  const inline = context?.promptJoiner === " ";
  const append = (text?: string) =>
    (inline ? [legacyText, text] : [text, legacyText]).filter(Boolean).join("\n\n");
  return {
    ...context,
    text: append(context?.text),
    ...(context?.participationAssessed
      ? {
          participationAssessed: {
            text: append(context.participationAssessed.text),
            fragments: [...context.participationAssessed.fragments, ...fragments],
          },
        }
      : {}),
    ...(context?.resumableText !== undefined
      ? { resumableText: append(context.resumableText) }
      : {}),
    fragments: [
      ...(context?.fragments ??
        (context?.text ? [{ kind: "conversation-data" as const, text: context.text }] : [])),
      ...fragments,
    ],
  };
}

export function buildCurrentInboundPrompt(params: {
  context: CurrentInboundPromptContext | undefined;
  prompt: string;
  preferResumableText?: boolean;
}): string {
  const contextText =
    params.preferResumableText === true
      ? (params.context?.resumableText ?? params.context?.text)
      : params.context?.text;
  const prefix = contextText?.trim() ?? "";
  return [prefix, params.prompt].filter(Boolean).join(params.context?.promptJoiner ?? "\n\n");
}

async function lockfileWillChange(workspaceDir: string, sourceWorkspaceDir: string | undefined) {
  if (!sourceWorkspaceDir) {
    return false;
  }
  const [source, copy] = await Promise.all(
    [sourceWorkspaceDir, workspaceDir].map((dir) =>
      fs.readFile(path.join(dir, "pnpm-lock.yaml")).catch(() => undefined),
    ),
  );
  return source !== undefined && !(copy && source.equals(copy));
}

export async function appendWorkspaceDependencyNotice(
  context: CurrentInboundPromptContext | undefined,
  sandbox: SandboxContext | null | undefined,
) {
  if (sandbox?.workspaceSource !== "managed-worktree") {
    return context;
  }
  const lockfile = await lstatIfExists(path.join(sandbox.workspaceDir, "pnpm-lock.yaml"));
  const changing = await lockfileWillChange(sandbox.workspaceDir, sandbox.sourceWorkspaceDir);
  if (!lockfile?.isFile() && !changing) {
    return context;
  }
  // A sandbox cloned from an older template keeps that template's install; checking out the
  // session commit rewrites a changed lockfile, so it is newer than pnpm's install record.
  const missing = !(await lstatIfExists(path.join(sandbox.workspaceDir, "node_modules")));
  const installed = missing
    ? undefined
    : await lstatIfExists(path.join(sandbox.workspaceDir, "node_modules", ".modules.yaml"));
  if (!missing && !changing && (!installed || !lockfile || installed.mtimeMs >= lockfile.mtimeMs)) {
    return context;
  }
  const installCommand =
    sandbox.docker.network === "none"
      ? "pnpm install --offline --frozen-lockfile"
      : "pnpm install --frozen-lockfile";
  const state = missing ? "not installed" : "older than pnpm-lock.yaml";
  return appendCurrentInboundContext(context, [
    {
      kind: "runtime-instruction",
      text: `At the start of this turn, dependencies are ${state} in this workspace. If you need them, run \`${installCommand}\` from the repository root.`,
    },
  ]);
}

export function attachSteeringRuntimeContext(
  message: AgentMessage,
  context: SteeringInboundContext | undefined,
): void {
  if (!context) {
    return;
  }
  const snapshot = (input: CurrentInboundPromptContext) => {
    const fragments = (
      input.fragments ?? [{ kind: "conversation-data" as const, text: input.text }]
    ).filter((fragment) => fragment.text.trim());
    const carrier = buildRuntimeContextCustomMessage(
      projectRuntimeContextFragments(fragments),
      fragments,
    );
    if (carrier) {
      Object.defineProperty(carrier, STEERING_RUNTIME_CONTEXT, {
        configurable: true,
        enumerable: true,
        value: carrier,
      });
    }
    return carrier;
  };
  let pending = context.consumeForSubmission?.bind(context);
  const attachedAt = Date.now();
  let carrier = pending ? undefined : snapshot(context);
  if (!pending && !carrier) {
    return;
  }
  Object.defineProperty(message, STEERING_RUNTIME_CONTEXT, {
    configurable: true,
    enumerable: true,
    value: pending
      ? () => {
          if (pending) {
            carrier = snapshot(pending());
            if (carrier) {
              carrier.timestamp = attachedAt;
            }
            pending = undefined;
          }
          return carrier;
        }
      : carrier,
  });
}

export function materializeSteeringRuntimeContext(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some((message) => Reflect.get(message, STEERING_RUNTIME_CONTEXT))) {
    return messages;
  }
  const projected: AgentMessage[] = [];
  for (const message of messages) {
    const runtimeContext = getSteeringRuntimeContext(message);
    if (runtimeContext && projected.at(-1) !== runtimeContext) {
      projected.push(runtimeContext);
    }
    projected.push(message);
  }
  return projected;
}

export function getSteeringRuntimeContext(
  message: AgentMessage,
): RuntimeContextCustomMessage | undefined {
  const value:
    | RuntimeContextCustomMessage
    | (() => RuntimeContextCustomMessage | undefined)
    | undefined = Reflect.get(message, STEERING_RUNTIME_CONTEXT);
  return typeof value === "function" ? value() : value;
}

export function resolveRuntimeContextPromptParts(params: {
  effectivePrompt: string;
  transcriptPrompt?: string;
  fragments?: RuntimeContextFragment[];
  allowRuntimeOnly?: boolean;
}) {
  const fragments = params.fragments?.filter((fragment) => fragment.text.trim());
  const runtimeContext = fragments?.map((fragment) => fragment.text).join("\n\n") ?? "";
  const transcriptPrompt = params.transcriptPrompt ?? params.effectivePrompt;
  const runtimeOnly =
    !transcriptPrompt.trim() && Boolean(runtimeContext) && params.allowRuntimeOnly !== false;
  const prompt = runtimeOnly
    ? RUNTIME_EVENT_USER_PROMPT
    : transcriptPrompt || params.effectivePrompt;
  return {
    prompt,
    modelPrompt:
      params.effectivePrompt && params.effectivePrompt !== prompt
        ? params.effectivePrompt
        : undefined,
    runtimeContext: runtimeContext || undefined,
    ...(runtimeOnly ? { runtimeOnly: true } : {}),
  };
}

export function buildRuntimeContextCustomMessage(
  runtimeContext: string | undefined,
  fragments?: RuntimeContextFragment[],
): RuntimeContextCustomMessage | undefined {
  const trimmedRuntimeContext = runtimeContext?.trim();
  if (!trimmedRuntimeContext) {
    return undefined;
  }
  return buildContextCustomMessage(trimmedRuntimeContext, OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE, {
    source: "openclaw-runtime-context",
    runtimeContextCarrier: true,
    ...(fragments?.length ? { fragments } : {}),
  });
}

export function buildSystemUpdateMessage(
  content: string,
  kind: "prompt-update" | "runtime-context",
  turnScoped: boolean,
  replay?: "append",
  fragments?: RuntimeContextFragment[],
): RuntimeContextCustomMessage {
  const dataRanges: RuntimeContextDataRange[] = [];
  const rendered =
    kind === "runtime-context" && fragments?.length
      ? projectRuntimeContextFragments(fragments, dataRanges)
      : content;
  return buildContextCustomMessage(rendered, SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE, {
    kind,
    turnScoped,
    ...(replay ? { replay } : {}),
    ...(dataRanges.length ? { dataRanges } : {}),
  });
}

const systemUpdateDetailsSchema = z.object({
  kind: z.enum(["prompt-update", "runtime-context"]),
  turnScoped: z.boolean(),
  dataRanges: z
    .array(z.object({ start: z.int().nonnegative(), end: z.int().positive() }))
    .optional(),
});

export function projectSystemUpdateMessage(message: AgentMessage): AgentMessage | undefined {
  if (message.role !== "custom" || !isOpenClawSystemUpdateMessage(message)) {
    return undefined;
  }
  const details = systemUpdateDetailsSchema.safeParse(message.details);
  if (!details.success) {
    return undefined;
  }
  const { kind, turnScoped, dataRanges } = details.data;
  const projected: UserMessage = {
    role: "user",
    content: message.content,
    timestamp: message.timestamp,
  };
  projected.operatorMessage = { turnScoped };
  if (kind === "runtime-context") {
    projected.runtimeContext = {};
  }
  if (kind === "runtime-context" && dataRanges?.length) {
    setRuntimeContextDataRanges(projected, dataRanges);
  }
  return projected;
}

function buildContextCustomMessage(
  content: string,
  customType: string,
  details: RuntimeContextCustomMessage["details"],
): RuntimeContextCustomMessage {
  return { role: "custom", customType, content, display: false, details, timestamp: Date.now() };
}
