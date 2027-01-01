import { spawnSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const transcribe = path.resolve("skills/openai-whisper-api/scripts/transcribe.sh");

describe.runIf(process.platform === "linux" || process.platform === "darwin")(
  "Whisper transcript output",
  () => {
    it.each(["recording", "hardlink", "symlink", "separate file"])(
      "checks the %s before requesting a transcription",
      (kind) => {
        const root = dirs.make("whisper input ");
        const audio = path.join(root, "voice memo.wav");
        const output = kind === "recording" ? audio : path.join(root, "transcript.json");
        writeFileSync(audio, "original");
        if (kind === "hardlink") {
          linkSync(audio, output);
        } else if (kind === "symlink") {
          symlinkSync(audio, output);
        }
        writeFileSync(
          path.join(root, "curl"),
          `#!/bin/sh
: > requested
echo '{"text":"fixture"}'
`,
          { mode: 0o700 },
        );

        const result = spawnSync("/bin/bash", [transcribe, audio, "--json", "--out", output], {
          cwd: root,
          encoding: "utf8",
          timeout: 5000,
          env: {
            PATH: root + ":/usr/bin:/bin",
            TMPDIR: root,
            OPENAI_API_KEY: "fixture",
            OPENAI_BASE_URL: "https://example.invalid/v1",
          },
        });
        expect(result.error).toBeUndefined();
        expect(readFileSync(audio, "utf8")).toBe("original");
        const requested = existsSync(path.join(root, "requested"));
        if (kind === "separate file") {
          expect(result.status, result.stderr).toBe(0);
          expect(requested).toBe(true);
          expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({ text: "fixture" });
        } else {
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("input audio");
          expect(requested).toBe(false);
        }
      },
    );
  },
);
