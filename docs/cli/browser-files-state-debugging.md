---
summary: "CLI reference for `openclaw browser` file uploads, downloads, dialogs, state emulation, cookies, storage, and debugging"
read_when:
  - You upload or download files or answer dialogs with `openclaw browser`
  - You emulate viewport, device, locale, or network state, or edit cookies and storage
  - You debug a failing browser action
title: "Browser files, state, and debugging"
sidebarTitle: "Browser files and state"
---

# `openclaw browser`: files, state, and debugging

File, dialog, state, and debugging commands for [`openclaw browser`](/cli/browser). Actions take a `ref` from `openclaw browser snapshot`.

## Files and dialogs

```bash
openclaw browser upload /tmp/openclaw/uploads/file.pdf --ref <ref>
openclaw browser upload job-a/report.pdf --ref <ref>
openclaw browser upload media://inbound/file.pdf --ref <ref>
openclaw browser waitfordownload
openclaw browser download <ref> report.pdf
openclaw browser dialog --accept
openclaw browser dialog --dismiss --dialog-id d1
```

### Uploads

You can upload files from the OpenClaw uploads folder (`/tmp/openclaw/uploads` by default) and inbound media (`media://inbound/<id>`). Other local paths, symlinks, and hardlinks are rejected. To upload two files with the same name, put each in its own folder, such as `job-a/report.pdf`.

- `--ref` clicks the button that opens the file chooser and selects the file in one step.
- `--input-ref` or `--element` sets a file input directly.
- With only a path, the file is used when the next file chooser opens.

### Downloads

Downloads go to `/tmp/openclaw/downloads` by default. Output paths must stay in that folder. If `/tmp/openclaw` is not usable, OpenClaw uses an `openclaw` folder in the system temp directory.

- `download <ref> <path>` clicks a ref and waits for the file.
- `waitfordownload` returns the oldest download that no action has returned yet, or waits for the next one. If it reports that a file was moved or deleted, run it again for the next one.

Files from an action that failed are not available to `waitfordownload`.

### Dialogs

Run `dialog` before the click or key press that opens the dialog. If an action is already blocked by a dialog, answer it with `--dialog-id`. The ID is in the text output, and in `browserState.dialogs.pending` in JSON output.

## State and storage

Viewport and emulation:

```bash
openclaw browser resize 1280 720
openclaw browser set viewport 1280 720
openclaw browser set offline on
openclaw browser set media dark
openclaw browser set timezone Europe/London
openclaw browser set locale en-GB
openclaw browser set geo 51.5074 -0.1278 --accuracy 25
openclaw browser set device "iPhone 14"
openclaw browser set headers '{"x-test":"1"}'
openclaw browser set headers --headers-json '{"X-Debug":"1"}'
openclaw browser set credentials myuser mypass   # --clear to remove
openclaw browser set geo 37.7749 -122.4194 --origin "https://example.com"   # --clear to remove
```

`set media` accepts `dark`, `light`, `no-preference`, or `none`. `set device` accepts Playwright device names.

Cookies and storage:

```bash
openclaw browser cookies
openclaw browser cookies set session abc123 --url https://example.com
openclaw browser cookies clear
openclaw browser storage local get
openclaw browser storage local set token abc123
openclaw browser storage session clear
```

`get` without a key lists all entries.

## Debugging

```bash
openclaw browser console --level error
openclaw browser pdf
openclaw browser responsebody "**/api"
openclaw browser highlight <ref>
openclaw browser errors --clear
openclaw browser requests --filter api
openclaw browser trace start
openclaw browser trace stop --out trace.zip
```

When an action fails (for example "not visible", "strict mode violation", or "covered"):

1. Run `snapshot --interactive` and retry with a role ref.
2. Run `highlight <ref>` to see which element is targeted.
3. Check `errors --clear` and `requests --filter api --clear` if the page behaves oddly.
4. Record a trace with `trace start`, reproduce the issue, then `trace stop` (prints `TRACE:<path>`). Trace files must stay in the OpenClaw temp folder, `/tmp/openclaw` by default.

`responsebody` cuts long responses and warns on stderr. Raise the limit with `--max-chars`. In JSON output, check `truncated`.

## Related

- [`openclaw browser`](/cli/browser)
- [Browser](/tools/browser)
