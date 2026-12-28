import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { writeWhisperFixture } from "../../test/helpers/whisper-cli.test-support.js";
import type { MsgContext } from "../auto-reply/templating.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import * as mediaServices from "../media/media-services.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import * as processes from "../process/exec.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { MediaAttachmentCache } from "./attachments.cache.js";
import { transcribeAudioAttachments, transcribeFirstAudio } from "./audio-preflight.js";
import * as sharing from "./audio-transcription-cache.js";
import {
  formatLocalAudioSelection,
  inspectLocalAudioSelection,
  recordLocalAudioBackendObservation,
} from "./local-audio.js";
import { createWhisperExecutable } from "./local-audio.test-support.js";
import { createSafeAudioFixtureBuffer } from "./runner.test-utils.js";

const transcript = "Alice and Bob, please respond.";
async function createAccounts(dir: string) {
  const callsPath = path.join(dir, "calls.txt");
  const failPath = path.join(dir, "fail-once");
  const command = await writeWhisperFixture(dir, callsPath, transcript, { failOnce: failPath });
  const model = path.join(dir, "fixture-model.bin");
  await fs.writeFile(model, "fixture, not an inference model");
  const cfg: OpenClawConfig = { plugins: { enabled: false }, tools: { media: { audio: {} } } };
  const contexts: MsgContext[] = await Promise.all(
    ["alice", "bob"].map(async (account) => {
      const audioPath = path.join(dir, account + ".wav");
      await fs.writeFile(audioPath, createSafeAudioFixtureBuffer());
      return {
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        OriginatingTo: "telegram:-1001234567",
        AccountId: account,
        MessageSid: "42",
        ChatType: "group",
        MessageThreadId: 9,
        media: [
          { path: audioPath, contentType: "audio/wav", fileName: "voice.wav", workspaceDir: dir },
        ],
      };
    }),
  );
  return {
    cfg,
    contexts,
    command,
    model,
    failPath,
    calls: async () => (await fs.readFile(callsPath, "utf8")).trim().split("\n").length,
    invoke: (index: number, overrides: Partial<MsgContext> = {}) =>
      transcribeFirstAudio({
        ctx: { ...structuredClone(contexts[index]), ...overrides },
        cfg,
      }),
  };
}
type Accounts = Awaited<ReturnType<typeof createAccounts>>;
async function useOggInputs(dir: string, contexts: MsgContext[]) {
  const bytes = createSafeAudioFixtureBuffer();
  for (const ctx of contexts) {
    const input = path.join(dir, ctx.AccountId + ".ogg");
    await fs.writeFile(input, bytes);
    ctx.media = [{ path: input, contentType: "audio/ogg", workspaceDir: dir }];
  }
  return bytes;
}
const unixTest = it.skipIf(process.platform === "win32");
function accountsTest(name: string, run: (fixture: Accounts) => Promise<void>) {
  unixTest(name, () =>
    withTestDir({ prefix: "openclaw-shared-audio-" }, async (dir) => {
      const fixture = await createAccounts(dir);
      await withEnvAsync(
        { PATH: dir, WHISPER_CPP_MODEL: fixture.model, SHERPA_ONNX_MODEL_DIR: undefined },
        () => run(fixture),
      );
    }),
  );
}

accountsTest("shares concurrent account preflights", async ({ contexts, cfg, calls, invoke }) => {
  const texts = await Promise.all(contexts.map((ctx) => transcribeFirstAudio({ ctx, cfg })));
  expect(texts).toEqual([transcript, transcript]);
  for (const ctx of contexts) {
    expect(ctx.media?.[0]?.transcribed).toBe(true);
    expect(ctx.CommandAuthorized).toBeUndefined();
    ctx.media = ctx.media?.map(({ transcribed: _transcribed, ...fact }) => fact);
  }
  expect(await invoke(1)).toBe(transcript);
  expect(await calls()).toBe(1);
});

for (const [name, overrides] of [
  ["chat", { OriginatingTo: "telegram:-1007654321" }],
  ["topic", { MessageThreadId: 10 }],
  ["message", { MessageSid: "43" }],
] satisfies Array<[string, Partial<MsgContext>]>) {
  accountsTest(`does not share across a different ${name}`, async ({ invoke, calls }) => {
    expect(await invoke(0)).toBe(transcript);
    expect(await invoke(1, overrides)).toBe(transcript);
    expect(await calls()).toBe(2);
  });
}

accountsTest(
  "keeps full audio processing independent of preflight",
  async ({ cfg, contexts, invoke, calls }) => {
    expect(await invoke(0)).toBe(transcript);
    expect(await transcribeAudioAttachments({ ctx: contexts[1]!, cfg })).toBe(transcript);
    expect(await calls()).toBe(2);
  },
);

for (const [joinMs, retryMs] of [
  [0, 0],
  [250, 0],
  [20_000, 19_500],
] as const) {
  accountsTest(
    `charges the wait for a hung CLI to the account joining at ${joinMs}ms`,
    async ({ command, contexts, invoke }) => {
      const fallback = "@Alice @Bob fallback";
      const bytes = await useOggInputs(path.dirname(command), contexts);
      await createWhisperExecutable(path.dirname(command), fallback);
      let now = 0;
      using clock = vi.spyOn(performance, "now");
      clock.mockImplementation(() => now);
      const started = createDeferred();
      const hung = createDeferred<never>();
      const budgets: (number | undefined)[] = [];
      const fallbackBudgets: (number | undefined)[] = [];
      using conversion = vi.spyOn(mediaServices, "runFfmpeg");
      conversion.mockImplementation(async (args) => {
        if (budgets.length > 0) {
          now += 500;
        }
        await fs.writeFile(args.at(-1)!, bytes);
        return "";
      });
      const run = processes.runExec;
      using exec = vi.spyOn(processes, "runExec");
      exec.mockImplementation((exe, args, options) => {
        const budget = typeof options === "number" ? options : options?.timeoutMs;
        if (exe === command) {
          budgets.push(budget);
          if (budgets.length === 1) {
            started.resolve();
            return hung.promise;
          }
        } else if (path.basename(exe) === "whisper") {
          fallbackBudgets.push(budget);
        }
        return run(exe, args, options);
      });
      const owner = invoke(0);
      await awaitGateBeforeSettlement(started.promise, owner, "First CLI never started");
      now = joinMs;
      const share = sharing.shareAudioTranscription;
      using join = vi.spyOn(sharing, "shareAudioTranscription");
      join.mockImplementationOnce((...args) => {
        const waiting = share(...args);
        now = 60_000;
        hung.reject(Object.assign(new Error("CLI timed out"), { timedOut: true }));
        return waiting;
      });
      const texts = await Promise.all([owner, invoke(1)]);
      expect(conversion.mock.calls.map(([, options]) => options?.timeoutMs)).toEqual(
        joinMs ? [45_000, joinMs] : [45_000],
      );
      expect(budgets).toEqual(retryMs ? [60_000, retryMs] : [60_000]);
      expect(fallbackBudgets).toEqual([60_000]);
      expect(texts).toEqual([fallback, retryMs ? transcript : fallback]);
    },
  );
}

accountsTest("separates same-object publications", async ({ cfg, invoke, calls }) => {
  try {
    setRuntimeConfigSnapshot(cfg);
    expect(await invoke(0)).toBe(transcript);
    expect(await invoke(1)).toBe(transcript);
    setRuntimeConfigSnapshot(cfg);
    expect(await invoke(1)).toBe(transcript);
    expect(await calls()).toBe(2);
  } finally {
    clearRuntimeConfigSnapshot();
  }
});

accountsTest("separates bytes and STT settings", async ({ invoke, calls, contexts, cfg }) => {
  expect(await invoke(0)).toBe(transcript);
  await fs.writeFile(contexts[1]!.media![0]!.path!, createSafeAudioFixtureBuffer(undefined, 0x52));
  expect(await invoke(1)).toBe(transcript);
  cfg.tools!.media!.audio!.language = "de";
  expect(await invoke(0)).toBe(transcript);
  expect(await calls()).toBe(3);
});

accountsTest("rechecks account scope", async ({ invoke, calls, cfg }) => {
  cfg.tools!.media!.audio!.scope = {
    rules: [{ action: "deny", match: { keyPrefix: "blocked:" } }],
  };
  expect(await invoke(0)).toBe(transcript);
  expect(await invoke(1, { SessionKey: "blocked:bob" })).toBeUndefined();
  expect(await calls()).toBe(1);
});

accountsTest("requires local media even on a hit", async ({ contexts, invoke, calls }) => {
  const audioPath = contexts[1]!.media![0]!.path!;
  const audio = await fs.readFile(audioPath);
  await fs.unlink(audioPath);
  expect(await invoke(1)).toBeUndefined();
  expect(await invoke(0)).toBe(transcript);
  expect(await invoke(1)).toBeUndefined();
  await fs.writeFile(audioPath, audio);
  expect(await invoke(1)).toBe(transcript);
  expect(await calls()).toBe(1);
});

accountsTest(
  "reserves sharing capacity before reading and across config publications",
  async ({ cfg, command, invoke, calls }) => {
    cfg.tools!.media!.audio!.maxBytes = 40 * 1024 * 1024;
    const dir = path.dirname(command);
    await writeWhisperFixture(dir, path.join(dir, "calls.txt"), transcript, {
      includeInputName: true,
    });
    const other = { MessageSid: "43" };
    let overlapping: { text: string | undefined; reads: number } | undefined;
    const reads = vi.spyOn(MediaAttachmentCache.prototype, "getBuffer");
    reads.mockImplementationOnce(async function (this: MediaAttachmentCache, params) {
      setRuntimeConfigSnapshot(cfg);
      const text = await invoke(1, other);
      overlapping = { text, reads: reads.mock.calls.length };
      reads.mockRestore();
      return this.getBuffer(params);
    });
    try {
      setRuntimeConfigSnapshot(cfg);
      expect(await invoke(0)).toBe(transcript + " audio.wav");
      expect(overlapping).toEqual({ text: transcript + " bob.wav", reads: 1 });
      expect(await invoke(1, other)).toBe(transcript + " audio.wav");
      expect(await invoke(0, other)).toBe(transcript + " audio.wav");
      expect(await calls()).toBe(3);
    } finally {
      reads.mockRestore();
      clearRuntimeConfigSnapshot();
    }
  },
);

accountsTest("isolates caller-owned processes", async ({ invoke, calls }) => {
  expect(await invoke(0)).toBe(transcript);
  expect(await withCommandProcessScope(() => invoke(1))).toBe(transcript);
  expect(await calls()).toBe(2);
});

accountsTest("isolates authored CLIs", async ({ invoke, calls, cfg, command, model }) => {
  cfg.tools!.media!.models = [
    {
      type: "cli",
      command,
      capabilities: ["audio"],
      args: ["-m", model, "-otxt", "-of", "{{OutputBase}}", "{{AttachmentPath}}"],
    },
  ];
  expect(await invoke(0)).toBe(transcript);
  expect(await invoke(1)).toBe(transcript);
  expect(await calls()).toBe(2);
});

accountsTest(
  "uses each account's own WAV when shared staging runs out of space",
  async ({ command, invoke, calls }) => {
    const dir = path.dirname(command);
    await writeWhisperFixture(dir, path.join(dir, "calls.txt"), "@Alice @Bob", {
      includeInputName: true,
    });
    const partials: string[] = [];
    const write = fs.writeFile.bind(fs);
    const staging = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
      if (typeof file !== "string" || path.basename(file) !== "audio.wav") {
        return write(file, data, options);
      }
      partials.push(file);
      await write(file, "partial", options);
      throw Object.assign(new Error("Scratch full"), { code: "ENOSPC" });
    });
    try {
      expect(await Promise.all([invoke(0), invoke(1)])).toEqual([
        "@Alice @Bob alice.wav",
        "@Alice @Bob bob.wav",
      ]);
    } finally {
      staging.mockRestore();
    }
    expect(partials.length).toBeGreaterThan(0);
    for (const file of partials) {
      await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await invoke(0)).toBe("@Alice @Bob audio.wav");
    expect(await invoke(1)).toBe("@Alice @Bob audio.wav");
    expect(await calls()).toBe(3);
  },
);

accountsTest(
  "frees the shared Ogg copy when only the converted WAV fits",
  async ({ contexts, command, invoke, calls }) => {
    const dir = path.dirname(command);
    await writeWhisperFixture(dir, path.join(dir, "calls.txt"), "@Alice @Bob", {
      includeInputName: true,
    });
    const bytes = await useOggInputs(dir, contexts);
    const staged: string[] = [];
    let scratchFull = true;
    const convert = vi.spyOn(mediaServices, "runFfmpeg").mockImplementation(async (args) => {
      const input = args[args.indexOf("-i") + 1]!;
      const output = args.at(-1)!;
      if (scratchFull && path.basename(input) === "audio.ogg") {
        expect(await fs.readFile(input)).toEqual(bytes);
        staged.push(input);
        await fs.writeFile(output, "partial WAV");
        throw Object.assign(new Error("FFmpeg failed"), {
          exitCode: 1,
          stderr:
            "\x1b[1;35m[out#0/wav @ 0x1234] \x1b[0m\x1b[1;31mError writing trailer: No space left on device\x1b[0m\n",
        });
      }
      if (scratchFull) {
        await expect(fs.stat(path.dirname(staged[0]!))).rejects.toMatchObject({ code: "ENOENT" });
      }
      await fs.writeFile(output, await fs.readFile(input));
      return "";
    });
    try {
      expect(await Promise.all([invoke(0), invoke(1)])).toEqual([
        "@Alice @Bob alice.wav",
        "@Alice @Bob bob.wav",
      ]);
      expect(staged.length).toBeGreaterThan(0);
      for (const file of staged) {
        await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
      }
      scratchFull = false;
      convert.mockImplementationOnce(async (args) => {
        throw Object.assign(new Error("FFmpeg failed"), {
          stderr: args.at(-1) + ": No space left on device\n",
        });
      });
      expect(await invoke(0)).toBe("@Alice @Bob alice.wav");
      convert.mockImplementationOnce(async (args) => {
        throw Object.assign(new Error("FFmpeg failed"), {
          stderr: args[args.indexOf("-i") + 1] + ": No space left on device\n",
        });
      });
      expect(await invoke(0)).toBeUndefined();
      convert.mockRejectedValueOnce(
        Object.assign(new Error("Unsupported codec"), {
          stderr:
            "Metadata:\n  title: \x1b[31mNo space left on device\x1b[0m\u2028Error writing trailer: No space left on device\nUnsupported codec",
        }),
      );
      expect(await invoke(0)).toBeUndefined();
      expect(await invoke(0)).toBe("@Alice @Bob audio.wav");
      expect(await invoke(1)).toBe("@Alice @Bob audio.wav");
      expect(await calls()).toBe(4);
    } finally {
      convert.mockRestore();
    }
  },
);

accountsTest(
  "releases sharing capacity after a failed transcription",
  async ({ cfg, invoke, calls, failPath }) => {
    cfg.tools!.media!.audio!.maxBytes = 40 * 1024 * 1024;
    await fs.writeFile(failPath, "fail");
    expect(await invoke(0)).toBeUndefined();
    expect(await invoke(1)).toBe(transcript);
    expect(await invoke(0)).toBe(transcript);
    expect(await calls()).toBe(2);
  },
);

for (const form of ["absolute", "relative"]) {
  accountsTest(
    `preserves Whisper launch and backend selection for ${form} symlink/.. PATH`,
    async ({ command, invoke, calls }) => {
      const root = path.dirname(command);
      const configured = path.join(root, "configured");
      const actual = path.join(root, "actual");
      await fs.mkdir(configured);
      await fs.mkdir(path.join(actual, "bin"), { recursive: true });
      await fs.symlink(path.join(actual, "bin"), path.join(configured, "alias"));
      const callsPath = path.join(root, "calls.txt");
      await writeWhisperFixture(actual, callsPath, transcript, {
        stderr: "whisper_backend_init_gpu: using CUDA0 backend",
      });
      await writeWhisperFixture(configured, callsPath, "DECOY TRANSCRIPT", {
        stderr: "no GPU found",
      });
      // CPU Sherpa wins initially but fails, allowing Whisper to report its backend.
      await fs.writeFile(path.join(actual, "sherpa-onnx-offline"), "#!/bin/sh\nexit 1\n", {
        mode: 0o700,
      });
      for (const name of ["tokens.txt", "encoder.onnx", "decoder.onnx", "joiner.onnx"]) {
        await fs.writeFile(path.join(actual, name), "fixture");
      }
      const directory = form === "absolute" ? configured : path.relative(process.cwd(), configured);
      await withEnvAsync(
        { PATH: directory + "/alias/..", SHERPA_ONNX_MODEL_DIR: actual },
        async () => {
          expect((await inspectLocalAudioSelection()).selected?.id).toBe("sherpa-onnx-offline");
          expect(await Promise.all([invoke(0), invoke(1)])).toEqual([transcript, transcript]);
          expect(await calls()).toBe(1);
          const selection = await inspectLocalAudioSelection();
          expect(selection.selected).toMatchObject({ id: "whisper-cli", observedBackend: "cuda" });
          expect(formatLocalAudioSelection(selection)).toContain("observed=cuda");
          expect(selection.entries.map((entry) => path.basename(entry.command!))).toEqual([
            "whisper-cli",
            "sherpa-onnx-offline",
          ]);
          // Replace the shared observation so only the independent launch can promote Whisper.
          recordLocalAudioBackendObservation({
            command: selection.selected!.entry!.command!,
            args: [],
            output: "no GPU found",
          });
          expect((await inspectLocalAudioSelection()).selected?.id).toBe("sherpa-onnx-offline");
          expect(await invoke(1, { ChatType: "direct" })).toBe(transcript);
          expect(await calls()).toBe(2);
          expect((await inspectLocalAudioSelection()).selected?.observedBackend).toBe("cuda");
        },
      );
    },
  );
}
