import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi, type Mock } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";

type OutputFixture = { dir: string; outputBase: string; outputPath: string };

export function registerTtsOutputCapabilityCliTests({
  mocks,
  tempDirs,
  convertTts,
  outputFixture,
  expectOutputFile,
  expectRuntimeErrorContains,
  firstGatewayCall,
  firstJsonOutput,
}: {
  mocks: { callGateway: Mock; runtime: { writeJson: Mock } };
  tempDirs: { make: (prefix: string) => string };
  convertTts: (...args: string[]) => Promise<void>;
  outputFixture: (extension: string, original: string) => Promise<OutputFixture>;
  expectOutputFile: (fixture: OutputFixture, contents: string) => Promise<void>;
  expectRuntimeErrorContains: (expected: string) => void;
  firstGatewayCall: () =>
    | { method?: unknown; params?: { provider?: unknown; voiceId?: unknown } }
    | undefined;
  firstJsonOutput: () => unknown;
}): void {
  it("refuses to overwrite existing files when TTS output rewrites an explicit extension", async () => {
    const fixture = await outputFixture(".wav", "existing-speech");
    const sourcePath = path.join(tempDirs.make("tts-source-"), "source.wav");
    const wav = Buffer.alloc(64);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(56, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    await fs.writeFile(sourcePath, wav);

    const primeGatewayTts = () =>
      mocks.callGateway.mockResolvedValueOnce({
        audioPath: sourcePath,
        provider: "google",
        outputFormat: "wav",
        voiceCompatible: false,
      });

    primeGatewayTts();
    const requestedMp3 = `${fixture.outputBase}.mp3`;
    await expect(convertTts("--gateway", "--output", requestedMp3)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Refusing to overwrite existing file at derived output path");
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    await expectOutputFile(fixture, "existing-speech");

    vi.clearAllMocks();
    primeGatewayTts();
    const freshMp3 = path.join(fixture.dir, "fresh.mp3");
    const freshWav = path.join(fixture.dir, "fresh.wav");
    await convertTts("--gateway", "--output", freshMp3);
    expect(await fs.readFile(freshWav)).toEqual(wav);

    vi.clearAllMocks();
    primeGatewayTts();
    await convertTts("--gateway", "--output", fixture.outputPath);
    expect(await fs.readFile(fixture.outputPath)).toEqual(wav);
  });

  it.each(["normal", "copy-failure", "interrupted-existing", "interrupted-absent"])(
    "keeps TTS publication and source custody for %s",
    async (mode) => {
      const fixture = await outputFixture(".wav", "existing-speech");
      const sourcePath = path.join(tempDirs.make("tts-source-"), "source.wav");
      const wav = Buffer.alloc(64);
      wav.write("RIFF", 0, "ascii");
      wav.writeUInt32LE(56, 4);
      wav.write("WAVEfmt ", 8, "ascii");
      await fs.writeFile(sourcePath, wav);
      if (mode === "interrupted-absent") {
        await fs.rm(fixture.outputPath);
      }
      mocks.callGateway.mockResolvedValueOnce({
        audioPath: sourcePath,
        provider: "google",
        outputFormat: "wav",
        voiceCompatible: false,
      });
      const scope = new AsyncWorkScope();
      const readFile = fs.readFile.bind(fs);
      vi.spyOn(fs, "readFile").mockImplementationOnce(async () => {
        const buffer = await readFile(sourcePath);
        if (mode.startsWith("interrupted")) {
          scope.beginClose(new Error("command interrupted"));
        }
        return buffer;
      });
      const writeFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        const [destination, data] = args;
        if (
          mode === "copy-failure" &&
          typeof destination === "string" &&
          destination.startsWith(fixture.dir) &&
          Buffer.isBuffer(data)
        ) {
          await writeFile(destination, data.subarray(0, 17));
          throw new Error("injected TTS copy failure");
        }
        await writeFile(...args);
      });
      const requested = fixture.outputBase;
      const running = scope.track(() =>
        convertTts("--gateway", "--voice", "alloy", "--output", requested),
      );
      if (mode === "copy-failure") {
        await expect(running).rejects.toThrow("exit 1");
        expectRuntimeErrorContains("injected TTS copy failure");
      } else {
        await running;
      }
      expect(firstGatewayCall()?.method).toBe("tts.convert");
      expect(firstGatewayCall()?.params?.provider).toBeUndefined();
      expect(firstGatewayCall()?.params?.voiceId).toBe("alloy");
      if (mode === "normal") {
        expect(firstJsonOutput()).toMatchObject({
          outputs: [{ path: fixture.outputPath, format: "wav" }],
        });
        expect(await fs.readFile(fixture.outputPath)).toEqual(wav);
      } else {
        expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
        if (mode === "interrupted-absent") {
          expect(await fs.readdir(fixture.dir)).toEqual([]);
        } else {
          await expectOutputFile(fixture, "existing-speech");
        }
      }
      await expect(fs.access(requested)).rejects.toThrow();
      expect(await fs.readFile(sourcePath)).toEqual(wav);
      await scope.drain();
    },
  );
}
