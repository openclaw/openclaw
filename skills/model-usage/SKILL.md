---
name: model-usage
description: "Summarize CodexBar local cost logs by model for Codex or Claude, including current or full breakdowns."
metadata:
  {
    "openclaw":
      {
        "emoji": "📊",
        "sandboxRuntime": "node",
        "os": ["darwin", "linux"],
        "requires": { "bins": ["codexbar"] },
        "install":
          [
            {
              "id": "brew-cask",
              "kind": "brew",
              "formula": "steipete/tap/codexbar",
              "bins": ["codexbar"],
              "label": "Install CodexBar CLI (Homebrew)",
            },
          ],
      },
  }
---

# Model usage

## Overview

Get per-model usage cost from CodexBar's local cost logs. Supports "current model" (most recent daily entry) or "all models" summaries for Codex or Claude.

CodexBar ships CLI builds for macOS and Linux. The skill requires `codexbar` on `PATH`. Its JavaScript helper runs with Node.js, Bun, or the full runtime embedded in a normal standalone OpenClaw executable. It also accepts exported CodexBar JSON through `--input`.

## Quick start

1. Fetch cost JSON via CodexBar CLI or pass a JSON file.
2. Run the bundled script with your installation's JavaScript runtime. Keep the whole skill directory together when copying it. The helper includes a separate JSON reader for older Node.js releases. Keep Node.js up to date.

```bash
node "{baseDir}/scripts/model_usage.mjs" --provider codex --mode current
node "{baseDir}/scripts/model_usage.mjs" --provider codex --mode all
node "{baseDir}/scripts/model_usage.mjs" --provider claude --mode all --format json --pretty
```

If Node.js is older or absent, use Bun 1.3.3 or later. On macOS and Linux, keep the flags below for live, file and stdin input. They ignore project startup scripts and `.env` files while keeping relative paths such as `CODEX_HOME` anchored to your current directory.

```bash
bun --config=/dev/null --no-env-file --no-install "{baseDir}/scripts/model_usage.mjs" --provider codex --mode current
```

With a normal JIT standalone OpenClaw installation, use the compiled executable's embedded Bun instead. This does not require `node` or `bun` on `PATH`:

```bash
BUN_BE_BUN=1 openclaw --config=/dev/null --no-env-file --no-install "{baseDir}/scripts/model_usage.mjs" --provider codex --mode current
```

Use this command only with the compiled standalone executable, not an npm launcher; substitute its full path if it is not named `openclaw` on `PATH`. The macOS app supplies its own `bun` to agent commands. Experimental trimmed AOT builds do not provide this general script mode; use a separately available Node.js or Bun runtime with those builds.

If a sandbox has only Python 3.9 or later, use the bundled Python helper for the same report. If the interpreter is named `python`, substitute it for `python3`.

```bash
python3 -I -B "{baseDir}/scripts/model_usage.py" --provider codex --mode current
```

## Existing scheduled reports

Saved jobs that call `python3 "{baseDir}/scripts/model_usage.py"` or `py -3` on Windows can still run with Python alone. The quotes matter when the installation path contains spaces. New jobs should use the JavaScript commands above. Switch saved jobs before removing Python. The old command can retire when the releases that documented it leave support.

## Current model logic

- Reads daily rows newest first until one identifies a model.
- Picks the model with the highest cost in that row.
- Falls back to the last entry in `modelsUsed` when breakdowns are missing.
- Override with `--mode current --model <name>` for a specific model; `--mode all` reports all models.

## Inputs

- Default: runs `codexbar cost --format json --provider <codex|claude>`.
- macOS and Linux: use the bundled Homebrew formula installer above for live local usage reads. Linux users can also use CodexBar's [AUR package](https://aur.archlinux.org/packages/codexbar-cli) or [official release tarballs](https://github.com/steipete/CodexBar/releases).
- On other platforms, run Node.js with `--input` and an exported CodexBar JSON file. With Bun on Windows, use `--cwd "{baseDir}"` in place of `--config=/dev/null` and pass an absolute file path or `-` for stdin.
- File or stdin:

```bash
codexbar cost --provider codex --format json > /tmp/cost.json
node "{baseDir}/scripts/model_usage.mjs" --input /tmp/cost.json --mode all
cat /tmp/cost.json | node "{baseDir}/scripts/model_usage.mjs" --input - --mode current
```

## Output

- Text (default) or JSON (`--format json --pretty`).
- CodexBar reports costs by model without a per-model token breakdown.
- Text shows cents, or up to three significant digits when a nonzero cost would round to zero. JSON keeps the numeric costs.

## References

- Read `references/codexbar-cli.md` for CLI flags and cost JSON fields.
