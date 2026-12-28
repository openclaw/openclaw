---
summary: "toolPolicy matchers, tool-group expansion, and splitSandboxBindSpec"
title: "Plugin SDK tool policy and sandbox helpers"
sidebarTitle: "Policy and sandbox"
read_when:
  - You are expanding tool groups or building a tool policy matcher
  - You are parsing a sandbox bind specification
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## Tool policy vocabulary

`openclaw/plugin-sdk/agent-harness-runtime` exposes these synchronous helpers
through `toolPolicy`:

- `toolPolicy.expandToolGroups(list?)` normalizes tool aliases, drops blank
  entries, expands core groups, and returns unique tool ids in first-seen order.
- `toolPolicy.createToolPolicyMatcher(policy?, writeAllowsApplyPatch = true)`
  returns a matcher for tool names. Deny entries win, an empty allow list is
  unrestricted, and `*` patterns and aliases work. By default, allowing `write`
  also allows `apply_patch`; pass `false` to turn that off.

Create a matcher for each operation. Do not reuse a decision after an `await`. To
test whether a list covers a tool, negate a matcher built with
`{ deny: entries }`, so an empty list covers nothing.

## Runtime tool allowlists

`applyEmbeddedAttemptToolsAllow(tools, toolsAllow?, options?)` filters concrete
runtime tools using the shared aliases, groups, and wildcard matching. An
undefined allowlist keeps all tools; an explicit empty list disables them.
Independent restrictions must each permit a tool.

`options.toolMeta(tool)` supplies the owning `pluginId` for plugin-group matching.
If a harness exposes a tool under another name, return its accepted policy names
from `options.toolAliases(tool)`. A restriction can match the original name or an
alias. The result keeps the original tool objects.

## Exec policy layering

`openclaw/plugin-sdk/agent-harness-runtime` exposes
`execPolicy.resolveExecModePolicy({ mode?, security, ask })` to resolve an exec
policy before projecting it into a backend's permission flags.

Layer global and per-agent policy before you call it. An explicit `mode` sets both
security and approval. Otherwise, an explicit `security` or `ask` replaces that
field and clears the inherited mode, and the other field keeps its inherited
value. An empty or absent layer changes nothing.

## Sandbox bind parsing

`openclaw/plugin-sdk/agent-harness-runtime` exports
`splitSandboxBindSpec(spec, options?)`. It returns raw
`{ host, container, options }` segments, or `null` when there is no host/container
separator. Windows host drive prefixes are preserved. Pass
`{ allowWindowsContainerPath: true }` to preserve them in container paths too.
This helper splits text; it does not validate or authorize a mount.

## Sandbox filesystem mappings

`SandboxContext`, exported by `openclaw/plugin-sdk/agent-harness-runtime`, exposes
its filesystem bridge through `fsBridge`. Supply readonly `pathMappings` on the
bridge: `{ hostRoot, containerRoot }` pairs for the backend's mounts, including
workspace, agent-workspace, and protected-resource mounts.

- The container root sets the path syntax. POSIX roots keep literal backslashes;
  Windows drive and UNC roots use Windows rules.
- The deepest matching root wins. Equal roots use the supplied order.
- An empty list admits no paths, and an unmatched path is refused. Bridges that
  omit the property still use the host root.
- The bridge must still enforce physical boundaries, mount visibility, and
  read-only policy.

Host-backed bridges can also expose `resolveReadPolicyPath()` to map an existing
read target into the container namespace. If you do, `readFile()` and `stat()`
must reject an `expectedPolicyPath` that no longer names the file they opened.

For directory failures, trusted backends can use `registerSandboxPublicGuidance(failure, remedy)`
from `openclaw/plugin-sdk/sandbox`. Codex returns the registered text verbatim to
the caller. Use only static, path-free recovery instructions. Never interpolate
paths, identifiers, credentials, guest output, or provider diagnostics. Keep
operator details on the original error or its cause. Throw the same registered
error or return the same registered failure result: registration follows object
identity and does not survive copying or serialization.

Codex calls the optional `SandboxBackendHandle.withDirectoryListing(list)` once
per directory listing, including each directory visited during recursive copy.
It wraps the requested-path check, any restricted read admission, and guest
enumeration, even when the policy is unrestricted or the bridge has no admission
hook. A denial can stop the operation before enumeration. Invoke `list` exactly
once and return its result or propagate its error. A backend may share workspace
preparation across commands in that callback, but must isolate concurrent and
subsequent listings. Do not cache authorization or skip per-command runtime and
cancellation checks. Without the callback, Codex runs the listing directly.

For restricted directory listings, including recursive copy, Codex calls the
optional `resolveDirectoryReadPolicyPath()` after checking the requested path.
Return a string when one path identifies both the policy target and the physical
guest directory. Otherwise return `policyPath` and `pinnedPath`, with any other
visible mappings of the same directory in `additionalPolicyPaths`. If a distinct
`pinnedPath` is exposed in the policy namespace, also include it in
`additionalPolicyPaths` so Codex requires a grant for that physical path.
Keep a guest-only physical path out of that array. Codex requires read
access to the requested path and the resolved target. The resolved target is
`pinnedPath` when exposed as a policy path, otherwise `policyPath`. Explicit
denials (including deny globs) on any verified name, including the physical
guest path, block listing. Other names need no separate grant. Codex verifies the guest working
directory against `pinnedPath` before returning entries.

Return `null` for a final symlink or non-directory that must not be followed.
Throw on resolution errors. Without this hook, Codex keeps the requested-path
check but skips canonical directory admission. Unrestricted reads skip the hook.

## Directory listing metadata

`SandboxContext.fsBridge.readDirectory` returns directory entries. Include
`isFile`, `size`, and `mtimeMs` when your listing has them, without following
symlinks. File browsers then skip a stat request per entry; if any field is
missing, they stat each entry. `isFile: false` with `isDirectory: false` marks an
entry such as a symlink that is not a regular file.

Listing metadata never grants permission to read an entry.
