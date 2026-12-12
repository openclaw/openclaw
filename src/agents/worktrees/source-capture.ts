import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { runWorkspaceInventoryCommandToFile } from "../../gateway/worker-environments/workspace-sync-inventory.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { openCommandStdinFile } from "../../process/command-stdin-file.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { shellEscape } from "../../shared/shell-quote.js";
import type { SandboxBackendHandle } from "../sandbox/backend-handle.types.js";
import { commandError, gitEnvironment, requireGit, runGit } from "./git.js";
import { exactIndexObjects } from "./snapshot-index-objects.js";

const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
const encodedBytes = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);
const checkoutBooleanKeys = [
  "core.filemode",
  "core.ignorecase",
  "core.symlinks",
  "core.precomposeunicode",
  "core.trustctime",
  "core.ignorestat",
] as const;
export const capturedCheckoutDefaults = {
  "core.filemode": "true",
  "core.ignorecase": "false",
  "core.symlinks": "true",
  "core.precomposeunicode": "false",
  "core.trustctime": "true",
  "core.ignorestat": "false",
  "core.autocrlf": "false",
  "core.safecrlf": "warn",
  "core.eol": "native",
  "core.checkstat": "default",
  "core.checkroundtripencoding": "SHIFT-JIS",
} as const;
const checkoutSettingSchema = z.union([
  z.tuple([z.enum(checkoutBooleanKeys), z.enum(["true", "false"])]),
  z.tuple([z.literal("core.autocrlf"), z.enum(["true", "false", "input"])]),
  z.tuple([z.literal("core.safecrlf"), z.enum(["true", "false", "warn"])]),
  z.tuple([z.literal("core.eol"), z.enum(["lf", "crlf", "native"])]),
  z.tuple([z.literal("core.checkstat"), z.enum(["default", "minimal"])]),
  z.tuple([
    z.literal("core.checkroundtripencoding"),
    z
      .string()
      .max(1024)
      .regex(/^[a-z0-9_, .-]*$/iu),
  ]),
]);
export const capturedWorktreeCheckoutSchema = z
  .object({
    head: oid,
    branch: z.string().startsWith("refs/heads/").nullable(),
    indexSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export const capturedWorktreeStashesSchema = z.array(
  z.object({ object: oid, message: z.string().refine((value) => !value.includes("\0")) }).strict(),
);
const sourceSchema = z
  .object({
    objectFormat: z.enum(["sha1", "sha256"]),
    originUrl: z.string(),
    transport: z.array(z.tuple([z.string(), z.string()])),
    pushDestinations: z.array(z.tuple([z.string(), z.array(z.string())])),
    pushFallback: z.tuple([z.string(), z.array(z.string())]).nullable(),
    checkoutSettings: z.array(z.tuple([checkoutSettingSchema, z.enum(["local", "worktree"])])),
    exclude: encodedBytes,
    excludesFiles: z.array(z.tuple([encodedBytes, z.enum(["local", "worktree"])])),
    commit: oid,
    baseRef: z.string().min(1),
    refs: z.array(
      z
        .object({
          name: z.string().startsWith("refs/"),
          object: oid,
          symbolic: z.string().startsWith("refs/").optional(),
        })
        .strict(),
    ),
    shallow: z.array(oid),
    stashes: capturedWorktreeStashesSchema,
    checkout: capturedWorktreeCheckoutSchema.optional(),
  })
  .strict();
export type CapturedWorktreeSource = z.infer<typeof sourceSchema>;
export const capturedWorktreeSettingsSchema = sourceSchema.pick({
  checkoutSettings: true,
  excludesFiles: true,
});
const partialCloneRecovery =
  "This partial clone is missing Git objects. Fetch its missing history inside the supported sandbox or make a complete clone, then retry; existing checkout files are preserved.";

export function capturedSourceGitEnvironment(directory: string): NodeJS.ProcessEnv {
  return gitEnvironment({
    PATH: process.env.PATH,
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: gitNullConfigPath(),
    GIT_CONFIG_GLOBAL: gitNullConfigPath(),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  });
}

const checkoutSettingsScript = `
checkout_settings = []
for key in ${JSON.stringify([...checkoutBooleanKeys, "core.autocrlf", "core.safecrlf", "core.eol", "core.checkstat", "core.checkroundtripencoding"])}:
    setting = subprocess.run(["git", "-C", root, "config", "--show-scope", "--null", "--get-all", key], env=env, capture_output=True)
    if setting.returncode not in (0, 1):
        raise RuntimeError("Source checkout settings are unavailable")
    fields = setting.stdout.split(b"\\0")
    values = {fields[index].decode(): fields[index + 1].decode() for index in range(0, len(fields) - 1, 2) if fields[index] in (b"local", b"worktree")}
    for scope, value in values.items():
        if key in ${JSON.stringify([...checkoutBooleanKeys, "core.autocrlf", "core.safecrlf"])}:
            value = value.lower()
            if value in ("", "true", "yes", "on"):
                value = "true"
            elif value in ("false", "no", "off"):
                value = "false"
            else:
                try:
                    value = "true" if int(value) else "false"
                except ValueError:
                    pass
        elif key in ("core.eol", "core.checkstat"):
            value = value.lower()
        checkout_settings.append([[key, value], scope])
`;

const sourceExcludeScript = `
def read_exclude(file, required=False):
    if file == os.devnull:
        return b""
    try:
        fd = os.open(file, os.O_RDONLY | os.O_NONBLOCK)
    except FileNotFoundError:
        if required:
            raise RuntimeError("Repository-local ignore rules are unavailable; include their file in the source sandbox and retry; checkout preserved")
        return b""
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise RuntimeError("Git local exclude rules are not a regular file; checkout preserved")
        return stream.read()
exclude_path = subprocess.check_output(["git", "-C", root, "rev-parse", "--git-path", "info/exclude"], env=env).decode().strip()
exclude_path = exclude_path if os.path.isabs(exclude_path) else os.path.join(root, exclude_path)
exclude = read_exclude(exclude_path)
local_excludes = subprocess.run(["git", "-C", root, "config", "--show-scope", "--null", "--type=path", "--get-all", "core.excludesFile"], env=env, capture_output=True)
if local_excludes.returncode not in (0, 1):
    raise RuntimeError("Git local exclude settings are unavailable")
fields = local_excludes.stdout.split(b"\\0")
excludes_files = []
values = {fields[index].decode(): fields[index + 1].decode() for index in range(0, len(fields) - 1, 2) if fields[index] in (b"local", b"worktree")}
for scope, extra_path in values.items():
    extra_path = extra_path if os.path.isabs(extra_path) else os.path.join(root, extra_path)
    excludes_files.append([base64.b64encode(read_exclude(extra_path, scope == "worktree" or "worktree" not in values)).decode(), scope])
`;

const inventoryScript = `import base64, hashlib, json, os, stat, subprocess, sys
root, requested, fallback, pinned, capture_checkout, refresh_default, lock_token = sys.argv[1:]
env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0")
def git(*args):
    return subprocess.check_output(["git", "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args], env=env, stderr=subprocess.PIPE).decode().strip()
def transport(args, timeout):
    try:
        return subprocess.run(["git", "-C", root, *args], env=env, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, b"", b"")
base = requested or "HEAD"
if fallback:
    retained = subprocess.run(["git", "-C", root, "show-ref", "--verify", "--quiet", requested], env=env, capture_output=True)
    if retained.returncode == 1:
        base = fallback
    elif retained.returncode != 0:
        raise RuntimeError("Retained worktree branch is unavailable")
if not pinned and refresh_default and "origin" in git("remote").splitlines():
    cached = subprocess.run(["git", "-C", root, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], env=env, capture_output=True)
    cached_ref = cached.stdout.decode().strip() if cached.returncode == 0 else ""
    cached_branch = cached_ref.removeprefix("refs/remotes/origin/") if cached_ref.startswith("refs/remotes/origin/") else ""
    default_requested = not requested or requested in (cached_branch, "origin/" + cached_branch, cached_ref)
    if default_requested:
        advertised = transport(["ls-remote", "--symref", "origin", "HEAD"], 30)
        branch = cached_branch
        if not requested and advertised.returncode == 0:
            for line in advertised.stdout.decode().splitlines():
                if line.startswith("ref: refs/heads/") and line.endswith("\\tHEAD"):
                    branch = line[len("ref: refs/heads/"):-len("\\tHEAD")]
        if branch:
            remote_ref = "refs/remotes/origin/" + branch
            fetched = transport(["fetch", "--no-auto-maintenance", "--no-recurse-submodules", "--no-tags", "--refmap=", "origin", "+refs/heads/" + branch + ":" + remote_ref], 60)
            if fetched.returncode != 0 and cached_branch:
                branch, remote_ref = cached_branch, cached_ref
            available = subprocess.run(["git", "-C", root, "rev-parse", "--verify", "--end-of-options", remote_ref + "^{commit}"], env=env, capture_output=True)
            if available.returncode == 0:
                base = remote_ref
                if requested == branch:
                    ancestor = subprocess.run(["git", "-C", root, "merge-base", "--is-ancestor", "refs/heads/" + branch, remote_ref], env=env, capture_output=True)
                    if ancestor.returncode == 1:
                        base = requested
commit = git("rev-parse", "--verify", "--end-of-options", (pinned or base) + "^{commit}")
refs = []
for line in git("for-each-ref", "--format=%(objectname) %(refname) %(symref)").splitlines():
    if line:
        fields = line.split(" ", 2)
        entry = dict(object=fields[0], name=fields[1])
        if fields[1] == "refs/remotes/origin/HEAD" and len(fields) == 3 and fields[2]:
            entry["symbolic"] = fields[2]
        refs.append(entry)
stash = next((entry for entry in refs if entry["name"] == "refs/stash"), None)
stashes = []
if stash:
    entries = git("reflog", "show", "--format=%H%x00%gs", "refs/stash")
    stashes = [dict(object=line.split("\\0", 1)[0], message=line.split("\\0", 1)[1]) for line in entries.splitlines() if line]
    if not stashes:
        stashes = [dict(object=stash["object"], message="Retained source stash")]
required_objects = [commit] + [entry["object"] for entry in refs if not entry["name"].startswith("refs/replace/")] + [entry["object"] for entry in stashes]
if capture_checkout:
    required_objects.append(git("rev-parse", "HEAD^{commit}"))
missing = subprocess.run(["git", "-C", root, "rev-list", "--objects", "--missing=print", "--stdin"], input=("\\n".join(required_objects) + "\\n").encode(), env=env, capture_output=True, check=True)
if any(line.startswith(b"?") for line in missing.stdout.splitlines()):
    raise RuntimeError(${JSON.stringify(partialCloneRecovery)})
shallow = git("rev-parse", "--git-path", "shallow")
shallow = shallow if os.path.isabs(shallow) else os.path.join(root, shallow)
with open(shallow) if os.path.exists(shallow) else open(os.devnull) as stream:
    reachable = {line.split(b" ", 1)[0].decode() for line in missing.stdout.splitlines()}
    boundaries = [entry for entry in stream.read().splitlines() if entry in reachable]
origin = subprocess.run(["git", "-C", root, "config", "--get", "remote.origin.url"], env=env, capture_output=True)
if origin.returncode not in (0, 1):
    raise RuntimeError("Source origin is unavailable")
settings = subprocess.run(["git", "-C", root, "config", "--null", "--get-regexp", r"^(remote\\..*\\.(url|pushurl)|branch\\..*\\.(remote|merge|pushremote|rebase)|remote\\.pushdefault|push\\.default)$"], env=env, capture_output=True)
if settings.returncode not in (0, 1):
    raise RuntimeError("Source upstream settings are unavailable")
transport_settings = [parts if len(parts) == 2 else [parts[0], "true"] for parts in (item.decode().split("\\n", 1) for item in settings.stdout.split(b"\\0") if item)]
push_destinations = [[remote, git("remote", "get-url", "--push", "--all", remote).splitlines()] for remote in git("remote").splitlines()]
push_default = subprocess.run(["git", "-C", root, "config", "--get", "remote.pushdefault"], env=env, capture_output=True)
if push_default.returncode not in (0, 1):
    raise RuntimeError("Source default push destination is unavailable")
default_remote = push_default.stdout.decode().strip() if push_default.returncode == 0 else push_destinations[0][0] if len(push_destinations) == 1 else "origin"
default_urls = next((urls for remote, urls in push_destinations if remote == default_remote), [default_remote] if push_default.returncode == 0 else [])
push_fallback = [default_remote, default_urls] if push_destinations or push_default.returncode == 0 else None
${sourceExcludeScript}
${checkoutSettingsScript}
result = dict(objectFormat=git("rev-parse", "--show-object-format"), originUrl=origin.stdout.decode().strip() if origin.returncode == 0 else "", transport=transport_settings, pushDestinations=push_destinations, pushFallback=push_fallback, checkoutSettings=checkout_settings, exclude=base64.b64encode(exclude).decode(), excludesFiles=excludes_files, commit=commit, baseRef=base, refs=refs, shallow=boundaries, stashes=stashes)
if capture_checkout:
    def gitpath(name):
        value = git("rev-parse", "--git-path", name)
        return value if os.path.isabs(value) else os.path.join(root, value)
    for name in ("rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"):
        if os.path.lexists(gitpath(name)):
            raise RuntimeError("Finish or abort the active Git operation before retrying; checkout preserved")
    if os.path.lexists(gitpath("index.lock")):
        with open(gitpath("index.lock"), "rb") as stream:
            if not lock_token or stream.read(128) != lock_token.encode():
                raise RuntimeError("Finish the active Git operation before retrying; checkout preserved")
    if git("rev-parse", "--shared-index-path"):
        raise RuntimeError("Convert the split index with git update-index --no-split-index before retrying; checkout preserved")
    sparse = subprocess.run(["git", "-C", root, "config", "--bool", "core.sparseCheckout"], env=env, capture_output=True)
    if sparse.returncode not in (0, 1) or sparse.stdout.strip() == b"true":
        raise RuntimeError("Expand the sparse checkout before retrying; checkout preserved")
    fd = os.open(gitpath("index"), os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise RuntimeError("Git index is not a regular file; checkout preserved")
        digest = hashlib.sha256(stream.read()).hexdigest()
    symbolic = subprocess.run(["git", "-C", root, "symbolic-ref", "--quiet", "HEAD"], env=env, capture_output=True)
    if symbolic.returncode not in (0, 1):
        raise RuntimeError("Git HEAD cannot be captured; checkout preserved")
    result["checkout"] = dict(head=git("rev-parse", "HEAD^{commit}"), branch=symbolic.stdout.decode().strip() if symbolic.returncode == 0 else None, indexSha256=digest)
if refresh_default and base.startswith("refs/remotes/origin/"):
    result["baseRef"] = base.removeprefix("refs/remotes/")
print(json.dumps(result))
`;

const cloneScript = `import base64, os, shutil, stat, subprocess, sys
source, destination, pinned = sys.argv[1:]
env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
def source_git(*args):
    return subprocess.check_output(["git", "-C", source, *args], env=env, stderr=subprocess.PIPE).strip()
object_format = source_git("rev-parse", "--show-object-format").decode()
subprocess.run(["git", "init", "--bare", "--template=", "--object-format=" + object_format, "--", destination], env=env, check=True, stdout=subprocess.DEVNULL)
refs = [line.split(b" ", 1) for line in source_git("for-each-ref", "--format=%(objectname) %(refname)").splitlines() if line]
source_head_commit = subprocess.run(["git", "-C", source, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], env=env, capture_output=True)
if source_head_commit.returncode not in (0, 128):
    raise RuntimeError("Source HEAD is unavailable")
objects = [entry[0] for entry in refs]
if source_head_commit.returncode == 0:
    objects.append(source_head_commit.stdout.strip())
if pinned:
    objects.append(source_git("rev-parse", "--verify", "--end-of-options", pinned + "^{commit}"))
missing = subprocess.run(["git", "-C", source, "rev-list", "--objects", "--missing=print", "--stdin"], input=b"\\n".join(objects) + b"\\n", env=env, capture_output=True, check=True)
if any(line.startswith(b"?") for line in missing.stdout.splitlines()):
    sys.exit(86)
shallow = source_git("rev-parse", "--git-path", "shallow").decode()
shallow = shallow if os.path.isabs(shallow) else os.path.join(source, shallow)
if os.path.exists(shallow):
    shutil.copyfile(shallow, os.path.join(destination, "shallow"))
with subprocess.Popen(["git", "-C", source, "pack-objects", "--stdout", "--revs"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as packed:
    packed.stdin.write(b"\\n".join(dict.fromkeys(objects)) + b"\\n")
    packed.stdin.close()
    subprocess.run(["git", "-C", destination, "index-pack", "--stdin", "--strict"], stdin=packed.stdout, env=env, check=True, stdout=subprocess.DEVNULL)
    if packed.wait() != 0:
        raise RuntimeError("Source objects are unavailable")
subprocess.run(["git", "-C", destination, "update-ref", "--stdin"], input=b"".join(b"create " + name + b" " + object_id + b"\\n" for object_id, name in refs), env=env, check=True)
source_head = subprocess.run(["git", "-C", source, "symbolic-ref", "--quiet", "HEAD"], env=env, capture_output=True)
if source_head.returncode == 0:
    subprocess.run(["git", "-C", destination, "symbolic-ref", "HEAD", source_head.stdout.decode().strip()], env=env, check=True)
elif source_head.returncode == 1:
    subprocess.run(["git", "-C", destination, "update-ref", "--no-deref", "HEAD", source_head_commit.stdout.decode().strip()], env=env, check=True)
else:
    raise RuntimeError("Source HEAD is unavailable")
cached_head = subprocess.run(["git", "-C", source, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], env=env, capture_output=True)
if cached_head.returncode == 0:
    subprocess.run(["git", "-C", destination, "symbolic-ref", "refs/remotes/origin/HEAD", cached_head.stdout.decode().strip()], env=env, check=True)
elif cached_head.returncode != 1:
    raise RuntimeError("Source default branch is unavailable")
root = source
${sourceExcludeScript}
${checkoutSettingsScript}
for (key, value), scope in checkout_settings:
    if scope == "worktree":
        subprocess.run(["git", "-C", destination, "config", "--local", "extensions.worktreeConfig", "true"], env=env, check=True)
    subprocess.run(["git", "-C", destination, "config", "--" + scope, key, value], env=env, check=True)
os.makedirs(os.path.join(destination, "info"), exist_ok=True)
with open(os.path.join(destination, "info", "exclude"), "wb") as output:
    output.write(exclude)
for content, scope in excludes_files:
    file = os.path.join(destination, "info", "source-excludes-" + scope)
    with open(file, "wb") as output:
        output.write(base64.b64decode(content))
    if scope == "worktree":
        subprocess.run(["git", "-C", destination, "config", "--local", "extensions.worktreeConfig", "true"], env=env, check=True)
    subprocess.run(["git", "-C", destination, "config", "--" + scope, "core.excludesFile", file], env=env, check=True)
stash = subprocess.run(["git", "-C", source, "reflog", "show", "--format=%H%x00%gs", "refs/stash"], env=env, capture_output=True)
if stash.returncode == 0 and stash.stdout.strip():
    entries = [line.split(b"\\0", 1) for line in stash.stdout.splitlines() if line]
    with subprocess.Popen(["git", "-C", source, "pack-objects", "--stdout", "--revs"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as packed:
        packed.stdin.write(b"\\n".join(entry[0] for entry in entries) + b"\\n")
        packed.stdin.close()
        subprocess.run(["git", "-C", destination, "index-pack", "--stdin", "--strict"], stdin=packed.stdout, env=env, check=True, stdout=subprocess.DEVNULL)
        if packed.wait() != 0:
            raise RuntimeError("Source stash objects are unavailable")
    subprocess.run(["git", "-C", destination, "update-ref", "-d", "refs/stash"], env=env, check=True)
    stash_env = dict(env, GIT_COMMITTER_NAME="OpenClaw", GIT_COMMITTER_EMAIL="openclaw@localhost")
    for object_id, message in reversed(entries):
        subprocess.run(["git", "-C", destination, "update-ref", "--create-reflog", "-m", message.decode(), "refs/stash", object_id.decode()], env=stash_env, check=True)
elif stash.returncode not in (0, 128):
    raise RuntimeError("Source stash history is unavailable")
settings = subprocess.run(["git", "-C", source, "config", "--null", "--get-regexp", r"^(remote\\.|branch\\.|push\\.default$|url\\..*\\.(insteadof|pushinsteadof)|core\\.sshcommand|credential\\.)"], env=env, capture_output=True)
if settings.returncode not in (0, 1):
    raise RuntimeError("Source transport settings are unavailable")
for item in settings.stdout.split(b"\\0"):
    if not item:
        continue
    key, separator, value = item.partition(b"\\n")
    value = value if separator else b"true"
    if key.startswith(b"url.") or (key.startswith(b"remote.") and (key.endswith(b".url") or key.endswith(b".pushurl"))):
        continue
    subprocess.run(["git", "-C", destination, "config", "--local", "--add", key.decode(), value.decode()], env=env, check=True)
for remote in source_git("remote").decode().splitlines():
    for key, flags in (("url", []), ("pushurl", ["--push"])):
        urls = source_git("remote", "get-url", *flags, "--all", "--", remote).decode().splitlines()
        for value in urls:
            if value and not os.path.isabs(value) and ":" not in value.split("/", 1)[0] and not value.startswith("~"):
                value = os.path.normpath(os.path.join(source, value))
            subprocess.run(["git", "-C", destination, "config", "--local", "--add", "remote." + remote + "." + key, value], env=env, check=True)
`;

export async function prepareWorktreeExportClone(params: {
  backend: SandboxBackendHandle;
  source: string;
  destination: string;
  checkoutCommit?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  params.assertCurrent();
  try {
    const result = await params.backend.runShellCommand({
      script: `python3 -c ${shellEscape(cloneScript)} "$1" "$2" "$3"`,
      args: [params.source, params.destination, params.checkoutCommit ?? ""],
      signal: params.signal,
      allowFailure: true,
    });
    if (result.code === 86) {
      throw new Error(partialCloneRecovery);
    }
    if (result.code !== 0) {
      throw new Error("Source export clone failed");
    }
  } catch (cause) {
    params.assertCurrent();
    if (cause instanceof Error && cause.message === partialCloneRecovery) {
      throw cause;
    }
    throw new Error(
      "Git source capture failed. Restore its repository metadata, or admit separately stored Git metadata through an explicit sandbox bind at its original absolute path, then retry; existing files are preserved.",
      { cause },
    );
  }
  params.assertCurrent();
}

const indexScript = `import hashlib, os, stat, subprocess, sys
root, expected = sys.argv[1:]
value = subprocess.check_output(["git", "-C", root, "rev-parse", "--git-path", "index"]).decode().strip()
target = value if os.path.isabs(value) else os.path.join(root, value)
fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
with os.fdopen(fd, "rb") as stream:
    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
        raise RuntimeError("Git index is not a regular file; checkout preserved")
    digest = hashlib.sha256()
    while chunk := stream.read(1048576):
        digest.update(chunk)
        sys.stdout.buffer.write(chunk)
    if digest.hexdigest() != expected:
        raise RuntimeError("Git index changed during capture; checkout preserved")
`;

const checkoutLocksScript = `import json, os, subprocess, sys
root, token, action, retained = sys.argv[1:]
def git(*args):
    return subprocess.check_output(["git", "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args], stderr=subprocess.PIPE).decode().strip()
def gitpath(name):
    value = git("rev-parse", "--git-path", name)
    return value if os.path.isabs(value) else os.path.join(root, value)
def release(paths):
    for target in reversed(paths):
        try:
            fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as stream:
                current = stream.read(128)
            if current == token.encode():
                os.unlink(target)
        except FileNotFoundError:
            pass
if action == "release":
    release(json.loads(retained))
elif action == "plan":
    symbolic = subprocess.run(["git", "-C", root, "symbolic-ref", "--quiet", "HEAD"], capture_output=True)
    if symbolic.returncode not in (0, 1):
        raise RuntimeError("Git HEAD cannot be locked; checkout preserved")
    branch = symbolic.stdout.decode().strip() if symbolic.returncode == 0 else ""
    if branch:
        git("check-ref-format", branch)
    paths = [gitpath("index.lock"), gitpath("HEAD.lock")]
    storage = subprocess.run(["git", "-C", root, "config", "--get", "extensions.refStorage"], capture_output=True)
    if storage.returncode not in (0, 1):
        raise RuntimeError("Git ref storage cannot be locked; checkout preserved")
    if storage.stdout.strip() == b"reftable":
        paths.append(gitpath("reftable/tables.list.lock"))
    elif branch:
        paths.append(gitpath(branch + ".lock"))
    print(json.dumps(paths))
else:
    paths = json.loads(retained)
    owned = []
    try:
        for target in paths:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            try:
                fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            except FileExistsError:
                fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(fd, "rb") as stream:
                    if stream.read(128) != token.encode():
                        raise
            else:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(token.encode())
            owned.append(target)
        print(json.dumps(paths))
    except BaseException:
        release(owned)
        raise RuntimeError("Finish the active Git operation before retrying; checkout preserved")
`;

export async function withCapturedWorktreeLocks<T>(
  params: {
    backend: SandboxBackendHandle;
    checkout: string;
    signal: AbortSignal;
    assertCurrent: () => void;
    retained?: { token: string; paths: string[] };
    persist?: (locks: { token: string; paths: string[] }) => Promise<void>;
    released?: () => Promise<void>;
  },
  run: (lockToken: string) => Promise<T>,
): Promise<T> {
  const token = params.retained?.token ?? randomUUID();
  const command = (action: "plan" | "acquire" | "release", paths = "[]") =>
    params.backend.runShellCommand({
      script: `python3 -c ${shellEscape(checkoutLocksScript)} "$1" "$2" "$3" "$4"`,
      args: [params.checkout, token, action, paths],
      ...(action !== "release" ? { signal: params.signal } : {}),
    });
  params.assertCurrent();
  const planned =
    params.retained?.paths ??
    z
      .array(z.string().min(1))
      .max(4)
      .parse(JSON.parse((await command("plan")).stdout.toString("utf8")));
  await params.persist?.({ token, paths: planned });
  const paths = JSON.stringify(planned);
  await command("acquire", paths);
  try {
    params.assertCurrent();
    return await run(token);
  } finally {
    await command("release", paths);
    await params.released?.();
  }
}

async function exportCommand(params: {
  backend: SandboxBackendHandle;
  command: string;
  inputPath?: string;
  outputPath: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const spec = await params.backend.buildExecSpec({
    command: params.command,
    env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    usePty: false,
    stdin: Boolean(params.inputPath),
  });
  if (params.inputPath && spec.stdinMode !== "pipe-open") {
    throw new Error("Source capture backend cannot accept Git object input");
  }
  let completed = false;
  try {
    await runWorkspaceInventoryCommandToFile({
      argv: spec.argv,
      baseEnv: spec.env,
      cwd: spec.cwd,
      prepareCurrent: spec.prepareCurrent,
      assertCurrent: () => {
        params.assertCurrent();
        spec.assertCurrent?.();
      },
      outputPath: params.outputPath,
      inputPath: params.inputPath,
      signal: params.signal,
      timeoutMs: 300_000,
    });
    params.assertCurrent();
    completed = true;
  } finally {
    await params.backend.finalizeExec?.({
      status: completed ? "completed" : "failed",
      exitCode: completed ? 0 : null,
      timedOut: false,
      token: spec.finalizeToken,
    });
  }
}

export async function inspectWorktreeSource(params: {
  backend: SandboxBackendHandle;
  workspace: string;
  baseRef?: string;
  fallbackBaseRef?: string;
  checkoutCommit?: string;
  captureCheckout?: boolean;
  refreshDefault?: boolean;
  lockToken?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<CapturedWorktreeSource> {
  params.assertCurrent();
  const inventory = await params.backend.runShellCommand({
    script: `python3 -c ${shellEscape(inventoryScript)} "$1" "$2" "$3" "$4" "$5" "$6" "$7"`,
    args: [
      params.workspace,
      params.baseRef ?? "",
      params.fallbackBaseRef ?? "",
      params.checkoutCommit ?? "",
      params.captureCheckout ? "1" : "",
      params.refreshDefault ? "1" : "",
      params.lockToken ?? "",
    ],
    signal: params.signal,
  });
  params.assertCurrent();
  return sourceSchema.parse(JSON.parse(inventory.stdout.toString("utf8")));
}

export async function exportWorktreeSource(params: {
  backend: SandboxBackendHandle;
  workspace: string;
  baseRef?: string;
  fallbackBaseRef?: string;
  checkoutCommit?: string;
  packPath: string;
  indexPath?: string;
  refreshDefault?: boolean;
  lockToken?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<CapturedWorktreeSource> {
  const source = await inspectWorktreeSource({
    ...params,
    captureCheckout: Boolean(params.indexPath),
  });
  const root = shellEscape(params.workspace);
  const objects = new Set([
    source.commit,
    ...source.refs
      .filter(({ name }) => !name.startsWith("refs/replace/"))
      .map(({ object }) => object),
    ...source.stashes.map(({ object }) => object),
    ...(source.checkout ? [source.checkout.head] : []),
  ]);
  if (params.indexPath && source.checkout) {
    await exportCommand({
      ...params,
      command: `python3 -c ${shellEscape(indexScript)} ${root} ${shellEscape(source.checkout.indexSha256)}`,
      outputPath: params.indexPath,
    });
    for (const object of exactIndexObjects(
      await fs.readFile(params.indexPath),
      source.objectFormat === "sha1" ? 20 : 32,
    ).keys()) {
      objects.add(object);
    }
  }
  const inputPath = `${params.packPath}.objects`;
  await fs.writeFile(inputPath, `${Array.from(objects).join("\n")}\n`, { flag: "wx", mode: 0o600 });
  try {
    await exportCommand({
      ...params,
      command: `git -C ${root} -c core.hooksPath=/dev/null -c core.fsmonitor=false pack-objects --stdout --revs`,
      inputPath,
      outputPath: params.packPath,
    });
  } finally {
    await fs.rm(inputPath, { force: true });
  }
  return source;
}

export async function validateCapturedWorktreeIndex(params: {
  root: string;
  indexPath: string;
  source: CapturedWorktreeSource;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<Buffer> {
  const bytes = await fs.readFile(params.indexPath);
  if (
    !params.source.checkout ||
    createHash("sha256").update(bytes).digest("hex") !== params.source.checkout.indexSha256
  ) {
    throw new Error("Captured Git index changed; checkout preserved.");
  }
  const objects = exactIndexObjects(bytes, params.source.objectFormat === "sha1" ? 20 : 32);
  const env = capturedSourceGitEnvironment(params.root);
  const actual = await requireGit(params.root, ["cat-file", "--batch-check"], {
    baseEnv: env,
    env,
    signal: params.signal,
    beforeRun: params.assertCurrent,
    input: [...objects.keys()].join("\n") + "\n",
  });
  const lines = actual.split("\n");
  if (
    [...objects].some(
      ([object, type], index) =>
        !new RegExp(`^${object} ${type} [0-9]+$`, "u").test(lines[index] ?? ""),
    )
  ) {
    throw new Error("Captured Git index depends on unavailable objects; checkout preserved.");
  }
  return bytes;
}

export async function importWorktreeSource(params: {
  root: string;
  publishedRoot?: string;
  packPath: string;
  source: CapturedWorktreeSource;
  signal?: AbortSignal;
  assertCurrent: () => void;
  merge?: { refs: readonly string[] };
}): Promise<void> {
  const { root, source, signal, assertCurrent } = params;
  const length = source.objectFormat === "sha1" ? 40 : 64;
  if (
    [
      source.commit,
      ...source.shallow,
      ...source.refs.map(({ object }) => object),
      ...source.stashes.map(({ object }) => object),
    ].some((value) => value.length !== length)
  ) {
    throw new Error("Sandbox source returned inconsistent Git identities.");
  }
  const env = capturedSourceGitEnvironment(root);
  const options = { baseEnv: env, env, signal, beforeRun: assertCurrent };
  assertCurrent();
  if (!params.merge) {
    await requireGit(
      root,
      ["init", "--quiet", "--template=", `--object-format=${source.objectFormat}`, "-b", "main"],
      options,
    );
    await fs.mkdir(path.join(root, ".git", "info"), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(root, ".git", "info", "exclude"),
      Buffer.from(source.exclude, "base64"),
      {
        mode: 0o600,
      },
    );
    const localExclude = source.excludesFiles.findLast(([, scope]) => scope === "local");
    if (localExclude) {
      const filename = path.join(".git", "info", "source-excludes");
      await fs.writeFile(path.join(root, filename), Buffer.from(localExclude[0], "base64"), {
        mode: 0o600,
      });
      await requireGit(
        root,
        [
          "config",
          "--local",
          "core.excludesFile",
          path.join(params.publishedRoot ?? root, filename),
        ],
        options,
      );
    }
    for (const [[key, value], scope] of source.checkoutSettings) {
      if (scope === "local") {
        await requireGit(root, ["config", "--local", key, value], options);
      }
    }
  } else if (
    (await requireGit(root, ["rev-parse", "--show-object-format"], options)) !== source.objectFormat
  ) {
    throw new Error(
      "Captured source uses a different Git object format; existing worktrees are preserved.",
    );
  }
  const refs = source.refs.filter(
    ({ name }) =>
      !name.startsWith("refs/replace/") && (!params.merge || params.merge.refs.includes(name)),
  );
  for (const { name, symbolic } of refs) {
    await requireGit(root, ["check-ref-format", name], options);
    if (symbolic) {
      await requireGit(root, ["check-ref-format", symbolic], options);
      if (
        name !== "refs/remotes/origin/HEAD" ||
        !symbolic.startsWith("refs/remotes/origin/") ||
        !source.refs.some((target) => target.name === symbolic && !target.symbolic)
      ) {
        throw new Error("Sandbox source returned an invalid remote HEAD target.");
      }
    }
  }
  const existingRefs = new Map<string, { object: string; symbolic: string }>();
  if (params.merge) {
    const inventory = await requireGit(
      root,
      ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"],
      options,
    );
    for (const line of inventory.split("\n").filter(Boolean)) {
      const [object, name, symbolic = ""] = line.split(" ");
      existingRefs.set(name!, { object: object!, symbolic });
    }
  }
  const shallowPath = path.join(root, ".git", "shallow");
  const shallowLock = `${shallowPath}.lock`;
  let ownsShallowLock = false;
  let boundaries: string[] = [];
  try {
    if (source.shallow.length) {
      assertCurrent();
      await (await fs.open(shallowLock, "wx", 0o600)).close();
      ownsShallowLock = true;
      const previous = params.merge
        ? (
            await fs.readFile(shallowPath, "utf8").catch((error: unknown) => {
              if (!hasErrnoCode(error, "ENOENT")) {
                throw error;
              }
              return "";
            })
          )
            .trim()
            .split("\n")
            .filter(Boolean)
        : [];
      boundaries = [...new Set([...previous, ...source.shallow])];
      await fs.writeFile(shallowLock, `${boundaries.join("\n")}\n`);
    }
    await using pack = await openCommandStdinFile(params.packPath);
    assertCurrent();
    const imported = await runCommandWithTimeout(
      [
        "git",
        ...(ownsShallowLock ? ["--shallow-file", shallowLock] : []),
        "-C",
        root,
        "index-pack",
        "--stdin",
        "--fix-thin",
        "--strict",
      ],
      {
        stdinFile: pack.stdinFile,
        baseEnv: env,
        signal,
        timeoutMs: 300_000,
        maxOutputBytes: 4096,
        terminateOnOutputLimit: true,
        killProcessTree: true,
        requireProcessTreeExtinction: true,
      },
    );
    if (imported.code !== 0 || imported.termination !== "exit") {
      throw commandError("git index-pack", imported);
    }
    if (ownsShallowLock) {
      for (const boundary of boundaries) {
        await requireGit(root, ["cat-file", "-e", `${boundary}^{commit}`], options);
        const remaining = boundaries.filter((entry) => entry !== boundary);
        await fs.writeFile(shallowLock, remaining.length ? `${remaining.join("\n")}\n` : "");
        const connected = await runGit(
          root,
          ["--shallow-file", shallowLock, "rev-list", "--quiet", boundary],
          options,
        );
        if (connected.termination !== "exit" || (connected.code !== 0 && connected.code !== 128)) {
          throw commandError("git rev-list shallow history", connected);
        }
        if (connected.code === 0) {
          boundaries = remaining;
        }
      }
      await fs.writeFile(shallowLock, boundaries.length ? `${boundaries.join("\n")}\n` : "");
      await requireGit(
        root,
        ["--shallow-file", shallowLock, "rev-list", "--quiet", source.commit],
        options,
      );
      assertCurrent();
      if (boundaries.length) {
        await fs.rename(shallowLock, shallowPath);
        ownsShallowLock = false;
      } else {
        await fs.rm(shallowPath, { force: true });
        await fs.rm(shallowLock);
        ownsShallowLock = false;
      }
    }
    await requireGit(root, ["update-ref", "--no-deref", "--stdin", "-z"], {
      ...options,
      input: `start\0${refs
        .filter(({ name, symbolic }) => name !== "refs/stash" && !symbolic)
        .flatMap(({ name, object }) => {
          const existing = existingRefs.get(name);
          const previous = existing?.object;
          if (
            existing?.symbolic ||
            previous === object ||
            (previous && !name.startsWith("refs/remotes/"))
          ) {
            return [];
          }
          return [
            previous ? `update ${name}\0${object}\0${previous}\0` : `create ${name}\0${object}\0`,
          ];
        })
        .join("")}prepare\0commit\0`,
    });
    for (const { name, symbolic } of refs) {
      if (symbolic && !existingRefs.has(name)) {
        await requireGit(root, ["symbolic-ref", name, symbolic], options);
      }
    }
    if (refs.some(({ name }) => name === "refs/stash")) {
      const existing = params.merge
        ? await runGit(root, ["reflog", "show", "--format=%H%x00%gs", "refs/stash"], options)
        : undefined;
      if (existing && existing.code !== 0 && existing.code !== 128) {
        throw commandError("git reflog show", existing);
      }
      const retained = new Map<string, number>();
      for (const entry of existing?.code === 0 ? existing.stdout.trim().split("\n") : []) {
        retained.set(entry, (retained.get(entry) ?? 0) + 1);
      }
      const incoming = source.stashes.filter(({ object, message }) => {
        const key = `${object}\0${message}`;
        const count = retained.get(key) ?? 0;
        if (count) {
          retained.set(key, count - 1);
          return false;
        }
        return true;
      });
      for (const { object, message } of incoming.toReversed()) {
        await requireGit(root, ["cat-file", "-e", `${object}^{commit}`], options);
        await requireGit(
          root,
          ["update-ref", "--create-reflog", "-m", message, "refs/stash", object],
          {
            ...options,
            env: {
              ...env,
              GIT_COMMITTER_NAME: "OpenClaw",
              GIT_COMMITTER_EMAIL: "openclaw@localhost",
            },
          },
        );
      }
    }
    await requireGit(root, ["cat-file", "-e", `${source.commit}^{commit}`], options);
    if (!params.merge) {
      await requireGit(root, ["update-ref", "--no-deref", "HEAD", source.commit], options);
      await requireGit(root, ["update-ref", "refs/openclaw/source/base", source.commit], options);
    }
    assertCurrent();
  } finally {
    if (ownsShallowLock) {
      await fs.rm(shallowLock, { force: true });
    }
  }
}
