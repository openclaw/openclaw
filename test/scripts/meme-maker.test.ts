import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import templates from "../../skills/meme-maker/references/templates.json" with { type: "json" };
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createSolidPngBuffer } from "../helpers/image-fixtures.js";
import { createScriptTestHarness } from "./test-helpers.js";

const execFileAsync = promisify(execFile);
const { createTempDir } = createScriptTestHarness();
const testNodeExecPath = resolveTestNodeExecPath();
const skillRoot = path.resolve("skills/meme-maker");
const scriptPath = path.join(skillRoot, "scripts/meme.mjs");
const template = templates.find((entry) => entry.id === "two-buttons")!;

function renderFixture(format: "svg" | "png", isolated = false, text = "Fish & chips") {
  const root = createTempDir("openclaw-meme-maker-");
  const cache = path.join(root, "cache");
  const imageDir = path.join(cache, "openclaw/meme-maker");
  fs.mkdirSync(imageDir, { recursive: true });
  const image = createSolidPngBuffer(32, 24, { r: 24, g: 160, b: 96 });
  fs.writeFileSync(path.join(imageDir, `${template.id}-${template.imgflipId}.jpg`), image);
  const hook = path.join(root, "offline.mjs");
  fs.writeFileSync(
    hook,
    `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "sharp") throw new Error("Sharp is unavailable");
  return nextResolve(specifier, context);
} });
globalThis.fetch = () => { throw new Error("Unexpected network access"); };
`,
  );
  let script = scriptPath;
  if (isolated) {
    fs.cpSync(skillRoot, path.join(root, "skill"), { recursive: true });
    script = path.join(root, "skill/scripts/meme.mjs");
  }
  const out = path.join(root, `meme.${format}`);
  const result = execFileAsync(
    testNodeExecPath,
    ["--import", hook, script, "render", template.id, "--text", text, "--out", out],
    { env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 30_000 },
  );
  return { image, out, result };
}

describe("meme-maker local rendering", () => {
  it.skipIf(process.platform !== "linux")(
    "retries a partial template write without caching the incomplete file",
    async () => {
      const root = createTempDir("openclaw-meme-cache-write-");
      const cache = path.join(root, "cache");
      const imageDir = path.join(cache, "openclaw/meme-maker");
      const hook = path.join(root, "template.mjs");
      fs.writeFileSync(hook, "globalThis.fetch = async () => new Response(new Uint8Array(8192));");
      const out = path.join(root, "meme.svg");
      const args = [
        "--import",
        hook,
        scriptPath,
        "render",
        template.id,
        "--text",
        "Retry",
        "--out",
        out,
      ];
      const options = { env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 5_000 };

      await expect(
        execFileAsync(
          "bash",
          ["-c", 'trap "" XFSZ; ulimit -f 1; exec "$@"', "meme-maker", testNodeExecPath, ...args],
          options,
        ),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("EFBIG") });
      expect(fs.existsSync(out)).toBe(false);
      expect(fs.readdirSync(imageDir)).toEqual([]);

      await execFileAsync(testNodeExecPath, args, options);
      const name = `${template.id}-${template.imgflipId}.jpg`;
      const image = Buffer.alloc(8192);
      expect(fs.readdirSync(imageDir)).toEqual([name]);
      expect(fs.readFileSync(path.join(imageDir, name))).toEqual(image);
      expect(fs.readFileSync(out, "utf8")).toContain(
        `data:image/jpeg;base64,${image.toString("base64")}`,
      );
    },
  );

  it("keeps a long caption complete without overflowing its text box height", async () => {
    const text =
      "First we carefully inspect every important user request before silently dropping the rest of their caption including this critical final punchline";
    const { out, result } = renderFixture("svg", true, text);
    await result;
    const svg = fs.readFileSync(out, "utf8");
    const lines = Array.from(svg.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g), (match) => match[1]);
    expect(lines.join(" ")).toBe(text);
    const { Resvg } = await import("@resvg/resvg-js");
    const caption = new Resvg(svg.replace(/<image[^>]*\/>/, "").replace(/ rotate\([^)]+\)/g, ""), {
      font: {
        fontFiles: [path.resolve("src/gateway/assets/session-card/Lato-Regular.ttf")],
        loadSystemFonts: false,
      },
    }).innerBBox()!;
    expect(caption.height).toBeLessThanOrEqual(template.boxes[0]!.h * template.height);
  });

  it("writes a self-contained SVG with escaped, box-centered text without optional rendering dependencies", async () => {
    const fish = "\u001b]8;;https://example.test/a+b\u0007Fish\u001b]8;;\u0007";
    const chips = "\u009d8;;https://example.test/c+d\u009cchips\u009d8;;\u009c";
    const { image, out, result } = renderFixture(
      "svg",
      true,
      `\u001b7\u001b[31m\u001b[K${fish}\u0007\u001b[0m\v&\f\u001b8${chips}\uffff`,
    );
    const { stdout } = await result;
    const svg = fs.readFileSync(out, "utf8");
    expect(stdout).toContain(out);
    expect(svg).toContain(`width="${template.width}" height="${template.height}"`);
    expect(svg).toContain(`data:image/jpeg;base64,${image.toString("base64")}`);
    const { Resvg } = await import("@resvg/resvg-js");
    const fontFiles = [path.resolve("src/gateway/assets/session-card/Lato-Regular.ttf")];
    const font = { fontFiles, loadSystemFonts: false };
    const caption = new Resvg(svg.replace(/<image[^>]*\/>/, ""), { font }).innerBBox()!;
    expect(svg).toContain(">Fish &amp;</tspan>");
    expect(svg).toContain(">chips</tspan>");
    expect(Math.abs(caption.x + caption.width / 2 - 138)).toBeLessThan(10);
  });

  it("directs SVG output when PNG rendering is unavailable without inviting package installs", async () => {
    const { out, result } = renderFixture("png", true);
    await expect(result).rejects.toMatchObject({
      stderr: "error: PNG output needs Chromium or Chrome. Use --out meme.svg instead.\n",
    });
    expect(fs.existsSync(out)).toBe(false);
  });

  it.runIf(process.env.OPENCLAW_LIVE_TEST === "1")(
    "renders a PNG at the template dimensions without Sharp",
    async () => {
      const { out, result } = renderFixture("png");
      await result;
      const png = fs.readFileSync(out);
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      const { default: photon } = await import("@silvia-odwyer/photon-node");
      const rendered = photon.PhotonImage.new_from_byteslice(png);
      try {
        expect([rendered.get_width(), rendered.get_height()]).toEqual([
          template.width,
          template.height,
        ]);
        const pixels = rendered.get_raw_pixels();
        expect([...pixels.subarray(0, 4)]).toEqual([24, 160, 96, 255]);
        expect(pixels.some((value, index) => index % 4 === 0 && value === 0)).toBe(true);
        expect(pixels.some((value, index) => index % 4 === 0 && value === 255)).toBe(true);
      } finally {
        rendered.free();
      }
    },
  );
});
