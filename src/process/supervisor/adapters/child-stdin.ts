import { Socket } from "node:net";
import type { Writable } from "node:stream";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import type { ManagedRunStdin } from "../types.js";

export function submitChildInput(
  stream: Writable | null | undefined,
  input: string,
  onInputSubmitted: () => void,
) {
  if (!stream?.writable || stream.destroyed || stream.writableEnded) {
    throw Object.assign(new Error("stdin is not writable"), { code: "EPIPE" });
  }
  const firstWrite = stream instanceof Socket && stream.bytesWritten === 0;
  try {
    stream.write(input);
  } catch (error) {
    onInputSubmitted();
    throw error;
  }
  const failure = stream.errored;
  if (firstWrite && failure && extractErrorCode(failure) === "EPIPE") {
    throw failure;
  }
  onInputSubmitted();
}

export function createManagedChildStdin(
  stream: Writable | null | undefined,
  end: () => void = () => stream?.end(),
  onWriteError?: (error: Error) => void,
): ManagedRunStdin | undefined {
  if (!stream) {
    return undefined;
  }
  let ended = stream.writableEnded || stream.writableFinished;
  let destroyed = stream.destroyed;
  let writeInFlight = false;
  let closedError: NodeJS.ErrnoException | undefined;
  stream.once("finish", () => {
    ended = true;
  });
  stream.once("close", () => {
    ended = true;
    destroyed = true;
  });
  stream.once("error", (error) => {
    destroyed = true;
    onWriteError?.(error);
  });
  return {
    get destroyed() {
      return destroyed || stream.destroyed;
    },
    get writable() {
      return !destroyed && !ended && stream.writable;
    },
    get writableEnded() {
      return ended || stream.writableEnded;
    },
    get writableFinished() {
      return stream.writableFinished;
    },
    write(data, callback) {
      if (destroyed || ended || !stream.writable) {
        const error = Object.assign(new Error("stdin is not writable"), { code: "EPIPE" });
        callback?.(error);
        onWriteError?.(error);
        return;
      }
      try {
        writeInFlight = true;
        stream.write(data, (error) => {
          writeInFlight = false;
          const code = extractErrorCode(error);
          callback?.(
            closedError && (code === "ECANCELED" || code === "ERR_STREAM_DESTROYED")
              ? closedError
              : error,
          );
        });
      } catch (error) {
        writeInFlight = false;
        callback?.(error instanceof Error ? error : new Error(String(error)));
      }
    },
    end() {
      if (ended || destroyed || stream.destroyed || stream.writableEnded) {
        return;
      }
      ended = true;
      try {
        end();
      } catch {}
    },
    destroy() {
      ended = true;
      destroyed = true;
      if (onWriteError && writeInFlight) {
        closedError ??= Object.assign(new Error("stdin is not writable"), { code: "EPIPE" });
      }
      try {
        stream.destroy(closedError);
      } catch {}
    },
  };
}
