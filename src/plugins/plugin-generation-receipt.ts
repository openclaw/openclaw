import { createHash, type Hash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  createRootFileOpenBatchSync,
  type RootFileOpenBatchSync,
} from "@openclaw/fs-safe/advanced";
import { getPluginGenerationMetrics } from "./plugin-generation-metrics.js";
import { drainPluginGenerationSteps } from "./plugin-generation-steps.js";
import { hashPluginSourceFile } from "./plugin-source-file.js";
import type { PluginCapturedSourceFact as PluginSourceContent } from "./plugin-source-verification.js";

type PluginGenerationReceipt = { signature: string; sourceDigest: string };
type PluginReceiptFile = {
  target: string;
  boundary: string;
  sizeBytes: number;
  native: boolean;
  onContent: (fact: PluginSourceContent) => void;
  onSource?: (source: string) => void;
  content?: PluginSourceContent;
};

export function createPluginGenerationReceipt(prepared?: PluginGenerationReceipt) {
  const events: Array<string | PluginReceiptFile> = [];
  let finished: PluginGenerationReceipt | undefined;
  let streamed: Hash | undefined = createHash("sha256");
  let streamPrefix = 0;
  let streamOpen = true;
  let streamPending = false;
  const copiedFiles = new WeakSet<PluginReceiptFile>();
  const publishContent = (file: PluginReceiptFile, content: PluginSourceContent) => {
    if (content.sizeBytes !== file.sizeBytes) {
      throw new Error(
        "Plugin source changed while preparing its reload; retry after the edit finishes.",
      );
    }
    if (!file.content) {
      file.content = content;
      file.onContent(content);
    }
  };
  const readContent = (
    file: PluginReceiptFile,
    receipt?: Hash,
    expected = file.content,
    openFile?: RootFileOpenBatchSync["openFile"],
  ) => {
    const decoder = file.onSource ? new StringDecoder("utf8") : undefined;
    let source = "";
    const content = hashPluginSourceFile(
      file.target,
      file.boundary,
      receipt,
      file.native ? file.content : undefined,
      openFile,
      decoder
        ? (chunk) => {
            source += decoder.write(chunk);
          }
        : undefined,
    );
    if (!file.native && expected && content.contentHash !== expected.contentHash) {
      throw new Error(
        "Plugin source changed while preparing its reload; retry after the edit finishes.",
      );
    }
    const metrics = getPluginGenerationMetrics();
    if (metrics) {
      metrics.receiptFileReads++;
      metrics.receiptReadBytes += content.sizeBytes;
    }
    publishContent(file, content);
    if (decoder) {
      file.onSource!(source + decoder.end());
    }
  };
  const inputSignature = () => {
    if (events.some((event) => typeof event !== "string" && !event.content)) {
      return undefined;
    }
    const signature = createHash("sha256");
    for (const event of events) {
      signature.update(
        JSON.stringify(
          typeof event === "string"
            ? ["marker", event]
            : ["file", event.sizeBytes, event.content!.contentHash],
        ),
      );
    }
    return signature.digest("hex");
  };
  return {
    marker(framed: string): void {
      if (!finished) {
        if (streamPending) {
          streamed = undefined;
        }
        events.push(framed);
        if (streamOpen && streamed) {
          streamed.update(framed);
          streamPrefix = events.length;
        }
      }
    },
    streamHash(): Hash | undefined {
      if (streamPending) {
        streamed = undefined;
      }
      streamPending = !finished && streamOpen && streamed !== undefined;
      return streamPending ? streamed : undefined;
    },
    file(
      params: Omit<PluginReceiptFile, "content"> & {
        prepared?: PluginSourceContent;
        copied?: boolean;
      },
      openFile?: RootFileOpenBatchSync["openFile"],
    ): void {
      const { prepared: content, copied, ...input } = params;
      const file: PluginReceiptFile = input;
      const copiedContent = copied === true && content !== undefined && !file.native;
      const fedByCopy = copiedContent && streamPending;
      if (streamPending && !fedByCopy) {
        streamed = undefined;
      }
      streamPending = false;
      if (finished) {
        if (content && file.native) {
          publishContent(file, content);
        } else {
          readContent(file, undefined, content, openFile);
        }
        return;
      }
      if (content) {
        publishContent(file, content);
      }
      if (copiedContent) {
        copiedFiles.add(file);
      }
      if (fedByCopy) {
        events.push(file);
        streamPrefix = events.length;
        return;
      }
      if (streamOpen && streamed && !prepared) {
        const stream = streamed;
        streamed = undefined;
        readContent(file, stream, file.content, openFile);
        streamed = stream;
      } else {
        streamOpen = false;
        if (!content && !file.native) {
          readContent(file, undefined, undefined, openFile);
        }
      }
      events.push(file);
      if (streamOpen && streamed) {
        streamPrefix = events.length;
      }
    },
    finish(): PluginGenerationReceipt {
      return drainPluginGenerationSteps(this.finishSteps());
    },
    *finishSteps(): Generator<void, PluginGenerationReceipt, void> {
      if (finished) {
        return finished;
      }
      const metrics = getPluginGenerationMetrics();
      if (metrics) {
        metrics.receiptPasses++;
      }
      const signature = inputSignature();
      const matched = signature !== undefined && prepared?.signature === signature;
      const resumed = !matched && !streamPending ? streamed : undefined;
      streamed = undefined;
      const receipt = matched ? undefined : (resumed ?? createHash("sha256"));
      const start = resumed ? streamPrefix : 0;
      for (const event of events.slice(0, start)) {
        if (typeof event !== "string" && event.onSource && copiedFiles.has(event)) {
          readContent(event, undefined, event.content);
        }
      }
      for (let offset = start; offset < events.length; offset += 32) {
        {
          using opened = createRootFileOpenBatchSync();
          const openFile = opened.openFile.bind(opened);
          for (const event of events.slice(offset, offset + 32)) {
            if (typeof event === "string") {
              receipt?.update(event);
            } else if (
              receipt ||
              !event.content ||
              (!event.native && (!copiedFiles.has(event) || event.onSource))
            ) {
              readContent(event, receipt, event.content, openFile);
            }
          }
        }
        yield;
      }
      finished = {
        signature: signature ?? inputSignature()!,
        sourceDigest: receipt ? receipt.digest("hex") : prepared!.sourceDigest,
      };
      events.length = 0;
      return finished;
    },
  };
}
