---
summary: "How OpenClaw limits file access to approved folders, the native helper setting, and Windows credential checks"
read_when:
  - You see `helper-unavailable` or `permission-unverified`
  - Windows refuses to read a secret file
  - You want to require native file protections
  - Writing plugin code that opens files
title: "Secure file operations"
---

OpenClaw uses [`@openclaw/fs-safe`](https://github.com/openclaw/fs-safe) when it opens files whose names come from a model, plugin, or channel. It keeps file access inside an approved folder.

It is not a sandbox. File permissions, OS users, containers, and tool policy still decide what an agent can damage. To isolate hostile users, run separate Gateways or use [sandboxing](/gateway/sandboxing).

<a id="what-stays-protected-without-native-acceleration" />

## What is protected

- Paths that escape the folder, such as `..`, are rejected.
- Symlinks and hardlinks are refused where the operation requires it, for example for secret files.
- State and config files are replaced in one step, so readers never see half a file.
- Secret and state files get private permissions.
- File reads and archive extraction have size limits.

<a id="default-javascript-fallback" />
<a id="platform-defaults" />
<a id="what-native-acceleration-adds" />

## Native helper

A native helper adds stronger protection against files changing during an operation. npm installs it as an optional package on:

- Linux x64 and arm64 (glibc 2.28 or newer, and musl)
- macOS x64 and arm64
- Windows x64

Set the mode in the Gateway's environment:

| `OPENCLAW_FS_SAFE_NATIVE_MODE` | Behavior                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `auto` (default)               | Use the helper when it is available. Otherwise use a JavaScript fallback where there is one. |
| `require`                      | Fail operations that cannot get the native protection.                                       |
| `off`                          | Do not use the helper.                                                                       |

`FS_SAFE_NATIVE_MODE` also works. Some operations need the helper in every mode: moves that must not overwrite a file, and secure credential reads on Windows.

`require` can also refuse deletes, new directories, and overwriting moves on some systems, such as Linux without `openat2`. See the upstream [platform matrix](https://github.com/openclaw/fs-safe/blob/v0.21.2/docs/security-model.md#native-root-mutation-capabilities) before you use it.

The older `FS_SAFE_PYTHON_MODE` and `OPENCLAW_FS_SAFE_PYTHON_MODE` names still work but are deprecated. Remove `FS_SAFE_PYTHON`, `OPENCLAW_FS_SAFE_PYTHON`, `OPENCLAW_PINNED_PYTHON`, and `OPENCLAW_PINNED_WRITE_PYTHON`; they have no effect.

### Errors

| Error                                | Meaning and fix                                                                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helper-unavailable`                 | The operation needs the native helper. Reinstall OpenClaw with optional dependencies, and do not set the mode to `off`.                                                                            |
| `permission-unverified`              | Windows could not verify who can read a secret file. The helper is missing, outdated, or turned off. Windows ARM64 is not supported. This affects file SecretRefs and GitHub identity credentials. |
| Missing `GLIBC_2.33` or `GLIBC_2.34` | An older helper is installed. Update OpenClaw.                                                                                                                                                     |

## Windows path boundaries

- A network root such as `\\server\share\workspace` and long paths such as `\\?\C:\workspace` work.
- A path inside a workspace, plugin folder, or extraction target must stay on that folder's own share. Use a relative path, or the same host and share spelling as the root.
- Do not remove `\\?\` or `\\.\` to get past a rejection. That can point Windows at a different host or device.

## Plugin and core guidance

- Use the `openclaw/plugin-sdk/*` file helpers for any path that comes from a message, model, config, or plugin input.
- Extract archives with the archive helpers, and set size, entry-count, and link limits.
- Read and write secrets with the secret helpers. Do not check file modes yourself.
- Replace files atomically when another process reads them.
- `nonBlockingRead` and the adapter `chmod` member are deprecated and ignored.
- If you use fs-safe directly, replace `configureFsSafePython` with `configureFsSafeNative` and omit `pythonPath`.

## Related

- [Security](/gateway/security)
- [Sandboxing](/gateway/sandboxing)
- [Exec approvals](/tools/exec-approvals)
- [Secrets](/gateway/secrets)
