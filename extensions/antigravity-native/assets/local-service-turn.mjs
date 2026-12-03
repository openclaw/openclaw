import { addAbortListener } from "node:events";
import { verificationAction } from "./local-service-verification.mjs";
import {
  conversationPattern,
  decoder,
  FRAME_BYTES,
  matches,
  nativeLines,
  onlyKeys,
  record,
  Refusal,
  send,
  TURN_BYTES,
} from "./local-service-wire.mjs";

export class AccountVerificationRequired extends Refusal {
  constructor(action) {
    super("account-verification-required");
    this.action = action;
  }
}

export const setupReadyResponse = "openclaw-ready";
const setupProbe = "Reply with exactly " + setupReadyResponse + ". Do not use tools.";

export async function turn(native, run, request, signal, socket, stream) {
  const proc = native(
    [
      "-p=",
      "--model",
      request.model,
      "--disable-slash-commands",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...(request.conversationId ? ["--conversation", request.conversationId] : []),
    ],
    run,
    signal,
  );
  const io = new AbortController();
  const lifetime = AbortSignal.any([signal, io.signal]);
  let writePrompt;
  let abort;
  try {
    await proc.spawned;
    signal.throwIfAborted();
    abort = addAbortListener(signal, () => socket.destroy());
    await stream?.onReady();
    let id;
    let terminal;
    const grant = request.bridge?.authorization.slice("Bearer ".length);
    for await (const line of nativeLines(proc.child.stdout, TURN_BYTES)) {
      signal.throwIfAborted();
      const frame = JSON.parse(decoder.decode(line));
      if (
        !id &&
        frame?.event === "result" &&
        typeof frame.result?.status === "string" &&
        frame.result.status !== "SUCCESS"
      ) {
        // Match only the pinned stock startup refusal before any prompt. Never relay
        // its message, which can contain account information or a verification URL.
        const error = frame.result.error;
        const description = [
          typeof error === "string" ? error : error?.message,
          frame.result.message,
          frame.result.response,
        ];
        if (
          description.some(
            (part) =>
              typeof part === "string" &&
              /\b(?:verify your account(?: in your browser)? to continue|verify your identity)\b/iu.test(
                part,
              ),
          )
        ) {
          throw new AccountVerificationRequired(
            request.mode === "startup" ? verificationAction(description) : undefined,
          );
        }
      }
      if (
        terminal !== undefined ||
        !record(frame) ||
        !["init", "step_update", "result"].includes(frame.event) ||
        (grant !== undefined && JSON.stringify(frame).includes(grant))
      ) {
        // The reserved owner settlement (including alternate JSON encodings) never comes from native stdout.
        throw new Error("invalid native turn output");
      }
      const frameWithLF = Buffer.concat([line, Buffer.from("\n")]);
      if (!id) {
        if (frame.event !== "init" || !matches(conversationPattern, frame.conversation_id)) {
          throw new Error("invalid native init");
        }
        id = frame.conversation_id;
        if (
          (request.conversationId && id !== request.conversationId) ||
          frame.init?.model !== request.model
        ) {
          // Let the Gateway report the specific mismatch, but open no prompt pipe.
          if (stream) {
            await send(socket, frameWithLF);
          }
          throw new Error("wrong native init");
        }
        if (request.mode === "startup") {
          // Never write or close stdin as a prompt on an admission-only check.
          return undefined;
        }
        writePrompt = (async () => {
          const promptLine = stream
            ? await stream.input.read(FRAME_BYTES, lifetime)
            : Buffer.from(JSON.stringify({ event: "user", message: { content: setupProbe } }));
          const prompt = JSON.parse(decoder.decode(promptLine));
          if (
            !record(prompt) ||
            !onlyKeys(prompt, ["event", "message"]) ||
            prompt.event !== "user" ||
            !record(prompt.message) ||
            !onlyKeys(prompt.message, ["content"]) ||
            typeof prompt.message.content !== "string"
          ) {
            throw new Error("invalid native prompt");
          }
          await send(proc.child.stdin, Buffer.concat([promptLine, Buffer.from("\n")]));
          proc.child.stdin.end();
        })();
        // Prompt refusal must interrupt even a native process waiting silently on stdin.
        void writePrompt.catch(() => {
          void proc.dispose();
        });
      } else if (frame.event === "result") {
        if (
          frame.result?.status !== "SUCCESS" ||
          frame.result.conversation_id !== id ||
          typeof frame.result.response !== "string"
        ) {
          throw new Error("native turn refused");
        }
        terminal = frame.result.response;
      } else if (frame.event !== "step_update" || frame.step_update?.conversation_id !== id) {
        throw new Error("native conversation changed");
      }
      if (stream) {
        await send(socket, frameWithLF);
      }
    }
    io.abort(); // Reject a still-missing prompt; a completed prompt ignores this.
    await writePrompt;
    if (terminal === undefined || !(await proc.exited)) {
      throw new Error("native turn exit");
    }
    signal.throwIfAborted();
    return terminal;
  } finally {
    abort?.[Symbol.dispose]();
    io.abort();
    await proc.dispose();
    await writePrompt?.catch(() => {});
  }
}
