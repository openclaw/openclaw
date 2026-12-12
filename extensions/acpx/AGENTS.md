# ACPX Extension Notes

## Purpose

Keep reusable ACP logic in `openclaw/acpx`. This plugin wraps `acpx`.

## Default Version Policy

Use published npm `acpx` in `extensions/acpx/package.json`.

## Unreleased ACPX Development Flow

1. Change `openclaw/acpx` first. Get explicit dependency approval before temporarily pinning its GitHub commit here.
2. Only if pnpm blocks build scripts, add `acpx: true` to `allowBuilds` in `pnpm-workspace.yaml` temporarily.
3. Run `pnpm install --lockfile-only --filter ./extensions/acpx`. Build and test a real ACP agent on an isolated Gateway.
4. After release, restore npm, refresh the lock and remove temporary build permission.

## Local Runtime Validation

Follow the [source-comment rule](../../AGENTS.md#design) in the wrapper. Capture wrapper-specific runtime guarantees in the [runtime tests](src/runtime.test.ts).

1. `pnpm install --filter ./extensions/acpx` (owned checkout only)
2. `pnpm test:extension acpx`
3. `pnpm build`
4. For runtime, wiring or direct chat changes, smoke-test real ACP on an isolated Gateway.

## Direct ACPX Binary Policy

- Use `extensions/acpx/node_modules/.bin/acpx`, never a global `acpx`.
