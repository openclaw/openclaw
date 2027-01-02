import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { shellEscape } from "openclaw/plugin-sdk/sandbox";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export type OpenShellGuestSkill = {
  receipt: string;
  files: { path: string; sha256: string; executable: boolean; sizeBytes: number }[];
};

type GuestStore = Pick<
  PluginStateKeyedStore<OpenShellGuestSkill, 2>,
  "observe" | "compareAndApply" | "entries" | "clear"
>;

export type OpenShellGuestStoreProvider = (runtime: string) => GuestStore;

export function openShellGuestPublications(store: GuestStore, workspace: string) {
  const prefix = digest(workspace) + ".";
  return {
    async list() {
      const published = new Map<string, string>();
      for (const { key, value } of await store.entries()) {
        if (key.startsWith(prefix)) {
          published.set(key.slice(prefix.length), value.receipt);
        }
      }
      return published;
    },
    async observe(destination: string) {
      const key = prefix + destination;
      let current = await store.observe(key);
      return {
        value: current.value,
        async replace(next: OpenShellGuestSkill | undefined) {
          const result = await store.compareAndApply(
            key,
            current.comparison,
            next
              ? { operation: "update", action: "set", value: next }
              : { operation: "delete", action: "delete" },
          );
          if (result.status === "conflict") {
            throw new Error("Another publisher changed the OpenShell skill record.");
          }
          if (next) {
            current = await store.observe(key);
            if (!isDeepStrictEqual(current.value, next)) {
              throw new Error("OpenShell skill publication lost its checkpoint.");
            }
          }
        },
      };
    },
  };
}

export function prepareOpenShellSkillPublication({
  runtime,
  target,
  files,
  directories,
  verify,
  read,
}: {
  runtime: string;
  target: string;
  files: OpenShellGuestSkill["files"];
  directories: ReadonlySet<string>;
  verify: (removed: number) => string[];
  read: (lines: string[]) => Promise<Buffer>;
}) {
  const run = async (lines: string[]) => (await read(lines)).toString("utf8");
  const order = [...files.map((file) => file.path), ...Array.from(directories).toReversed()];
  const paths = order.map((name) => shellEscape("./" + name));
  const firstChild = new Map<string, number>();
  for (const [index, name] of order.entries()) {
    const parent = path.posix.dirname(name);
    if (!firstChild.has(parent)) {
      firstChild.set(parent, index);
    }
  }
  const scope = digest([
    runtime,
    target,
    files.map((file) => [file.path, file.sha256, file.executable]),
  ]);
  const fingerprint = (state: string) => digest([scope, state]);
  const entryFormat = "'%d:%i:%f:%u:%g|%h:%s:%y:%z'";
  const stamp = [
    'at_target() { test ! -L "$3" && test ! -L "$2" && test .. -ef "$2" && test ! -L "$2/$1" && test . -ef "$2/$1"; }',
    "stamp_here() (",
    'at_target "$@" || exit 1',
    'if [ -z "${4:-}" ]; then stat -c %z . || exit 1; fi',
    "stat -c %d:%i .. || exit 1",
    "stat -c '%d:%i:%f:%u:%g:%w|%h:%s:%y' . || exit 1",
    "(",
    `set -- ${paths.join(" ")}`,
    'while [ "$#" -gt 0 ] && ! test -e "$1" && ! test -L "$1"; do shift; done',
    `if [ "$#" -gt 0 ]; then stat -c ${entryFormat} "$@" || exit 1; fi`,
    ") || exit 1",
    'at_target "$@"',
    ")",
    "stamp() (",
    'check_root "$@" || exit 1',
    'test ! -L "$1" && cd "$1" || exit 1',
    'if [ -n "${4:-}" ]; then test "$4" = "$(stat -c %d:%i .)" || exit 1; fi',
    'stamp_here "$1" "$2" "$3"',
    ")",
  ];
  const withoutDirectoryCtime = (state: string) => state.slice(state.indexOf("\n") + 1);
  const evidence = (moved: string) => {
    const [parent, root, ...entries] = moved.trimEnd().split("\n");
    const removed = paths.length - entries.length;
    if (!parent || !root || removed < 0) {
      throw new Error("OpenShell returned an incomplete skill inventory");
    }
    const unchangedParentAtFirstRemoval = new Map<number, string>();
    for (const [offset, line] of [root, ...entries].entries()) {
      const directory = offset === 0 ? "." : order[removed + offset - 1]!;
      const child = firstChild.get(directory);
      if (child !== undefined) {
        unchangedParentAtFirstRemoval.set(child, line);
      }
    }
    const directoryIdentity = (line: string) => line.split("|", 1)[0];
    return {
      removed,
      root: digest([scope, parent, directoryIdentity(root)]),
      entries: entries.map((line, offset) => {
        const index = removed + offset;
        return digest([
          scope,
          index,
          index < files.length ? line : directoryIdentity(line),
          unchangedParentAtFirstRemoval.get(index),
        ]);
      }),
    };
  };
  const retirementReceipt = (state: string) => {
    const detached = withoutDirectoryCtime(state);
    const inventory = evidence(detached);
    if (inventory.removed) {
      throw new Error("OpenShell did not record the complete published skill");
    }
    return [fingerprint(state), fingerprint(detached), inventory.root, ...inventory.entries].join(
      "-",
    );
  };
  const pendingId = (value: string) => {
    const parts = value.split("-");
    return (parts.length === 2 || parts.length === paths.length + 4) &&
      /^[a-f0-9]{64}$/u.test(parts[0]!)
      ? parts[0]
      : undefined;
  };
  const retire = async (supplied: string, stagedOnly = false): Promise<"verified" | "occupied"> => {
    if (
      !/^[a-f0-9]{64}(?:-[a-f0-9]{64})+$/u.test(supplied) ||
      ![2, paths.length + 3, paths.length + 4].includes(supplied.split("-").length)
    ) {
      throw new Error("OpenShell cannot verify the stored skill receipt.");
    }
    const id = pendingId(supplied);
    const receipt = id ? supplied.slice(id.length + 1) : supplied;
    const reserved = id && !receipt.includes("-");
    const held = id ? `.publishing-${id}` : `.retiring-${fingerprint(receipt)}`;
    const deleting = held + "-d";
    const response = await run([
      ...(stagedOnly ? [] : ["if ! command -v sha256sum >/dev/null; then printf compare:; fi"]),
      ...verify(0),
      ...stamp,
      `held=${held}`,
      `deleting=${deleting}`,
      'if test -e "$deleting" || test -L "$deleting"; then',
      "  printf deleting:",
      '  if test -e "$held" || test -L "$held" || test -L "$deleting" || ! test -d "$deleting"; then printf occupied; exit 0; fi',
      '  invalid=$(find "./$deleting" ! -type d ! -type f -print -quit) || exit 1',
      '  if [ -n "$invalid" ]; then printf occupied; exit 0; fi',
      '  if ! snapshot=$(stamp "$deleting" "$2" "$3"); then printf occupied; exit 0; fi',
      '  printf "%s\\n" "$snapshot"',
      "  exit 0",
      "fi",
      'if test -e "$held" || test -L "$held"; then set -- "$held" "$2" "$3"; printf moved:; fi',
      'if ! test -e "$1" && ! test -L "$1"; then printf absent; exit 0; fi',
      ...(stagedOnly || reserved
        ? ['if [ "$1" != "$held" ]; then printf occupied; exit 0; fi']
        : []),
      ...(reserved ? [] : ['if ! verify "$@"; then printf occupied; exit 0; fi']),
      'stamp "$@"',
    ]);
    const compareBytes = response.startsWith("compare:");
    const snapshot = compareBytes ? response.slice("compare:".length) : response;
    if (snapshot === "absent") {
      return "verified";
    }
    const resuming = snapshot.startsWith("deleting:");
    const moved = resuming || snapshot.startsWith("moved:");
    const state = moved ? snapshot.slice(snapshot.indexOf(":") + 1) : snapshot;
    const movedState = withoutDirectoryCtime(state);
    const active = resuming ? deleting : held;
    const retained = (name = active) =>
      new Error(
        `OpenShell skill changed during cleanup. Recover its files from ${path.posix.join(path.posix.dirname(target), name)}.`,
      );
    let removed = 0;
    if (moved) {
      if (state === "occupied") {
        throw retained();
      }
      const [, detached, root, ...entries] = receipt.split("-");
      const current = evidence(movedState);
      removed = current.removed;
      if (
        reserved
          ? current.root !== receipt
          : entries.length !== paths.length ||
            current.root !== root ||
            current.entries.some((entry, index) => entry !== entries[removed + index]) ||
            ((!resuming || removed === 0) && fingerprint(movedState) !== detached)
      ) {
        throw retained();
      }
    } else if (
      state === "occupied" ||
      (id
        ? fingerprint(movedState) !== receipt.split("-")[1]
        : retirementReceipt(state) !== receipt)
    ) {
      return "occupied";
    }
    if (compareBytes && removed < files.length) {
      const remaining = files.slice(removed);
      const contents = await read([
        ...verify(removed),
        ...stamp,
        ...(moved ? [`set -- ${active} "$2" "$3"`] : []),
        'verify "$@" || exit 1',
        'test ! -L "$1" && cd "$1" || exit 1',
        'actual=$(stamp_here "$@") || exit 1',
        `test "$actual" = ${shellEscape(state.trimEnd())} || exit 1`,
        "copy() {",
        "  if command -v cat >/dev/null; then cat; return; fi",
        "  while IFS= read -r line; do printf '%s\\n' \"$line\"; done",
        "  printf '%s' \"$line\"",
        "}",
        ...remaining.map((file) => "copy < " + shellEscape("./" + file.path) + " || exit 1"),
      ]);
      let offset = 0;
      for (const file of remaining) {
        const bytes = contents.subarray(offset, offset + file.sizeBytes);
        if (
          bytes.length !== file.sizeBytes ||
          createHash("sha256").update(bytes).digest("hex") !== file.sha256
        ) {
          if (moved) {
            throw retained();
          }
          return "occupied";
        }
        offset += file.sizeBytes;
      }
      if (offset !== contents.length) {
        throw new Error("OpenShell returned an unexpected skill inventory");
      }
    }
    const retryingUnverifiedStage = reserved && stagedOnly && !resuming;
    const changed = moved && !retryingUnverifiedStage ? "retained" : "occupied";
    const retired = await run([
      ...verify(removed),
      ...stamp,
      `held=${active}`,
      `deleting=${deleting}`,
      ...(!resuming
        ? ['if test -e "$deleting" || test -L "$deleting"; then printf retained; exit 0; fi']
        : []),
      moved
        ? 'set -- "$held" "$2" "$3"'
        : 'if test -e "$held" || test -L "$held"; then printf retained; exit 0; fi',
      `if ! verify "$@"; then printf ${changed}; exit 0; fi`,
      "command -v rm >/dev/null && command -v rmdir >/dev/null || exit 1",
      'check_root "$@" || exit 1',
      'test ! -L "$1" && cd "$1" || exit 1',
      'actual=$(stamp_here "$@") || exit 1',
      `if [ "$actual" != ${shellEscape(state.trimEnd())} ]; then printf ${changed}; exit 0; fi`,
      'at_target "$@" || exit 1',
      ...(moved ? [] : ['mv -nT "../$1" "../$held" || exit 1']),
      'if ! actual=$(stamp_here "$held" "$2" "$3" moved) ||',
      `   [ "$actual" != ${shellEscape(movedState.trimEnd())} ] ||`,
      '   ! verify . "$2/$held" "$3"; then',
      "  printf retained; exit 0",
      "fi",
      'at_target "$held" "$2" "$3" || exit 1',
      ...(!resuming
        ? [
            'mv -nT "../$held" "../$deleting" || exit 1',
            'if ! actual=$(stamp_here "$deleting" "$2" "$3" moved) ||',
            `  [ "$actual" != ${shellEscape(movedState.trimEnd())} ] || ! verify . "$2/$deleting" "$3"; then printf changed; exit 0; fi`,
          ]
        : []),
      ...paths
        .slice(removed)
        .map(
          (name, index) => `${removed + index < files.length ? "rm" : "rmdir"} ${name} || exit 1`,
        ),
      'at_target "$deleting" "$2" "$3" || exit 1',
      'rmdir "../$deleting"',
      "printf verified",
    ]);
    if (retired === "changed") {
      throw retained(deleting);
    }
    if (retired === "retained") {
      throw retained();
    }
    if (retired !== "verified" && retired !== "occupied") {
      throw new Error("OpenShell did not confirm remote skill retirement");
    }
    return retired;
  };
  const publish = async (
    write: string[],
    checkpoint: (receipt: string) => Promise<void>,
    knownReceipt?: string,
  ): Promise<"verified" | "occupied" | { created: string }> => {
    if (knownReceipt) {
      await retire(knownReceipt, true);
    }
    const id = randomBytes(32).toString("hex");
    const stage = `.publishing-${id}`;
    const destinationStatus = [
      'if verify "$@"; then printf verified; else printf occupied; fi',
      'check_root "$@" || exit 1',
      "exit 0",
    ];
    const reserved = await run([
      ...verify(0),
      ...stamp,
      'if test -e "$1" || test -L "$1"; then',
      ...destinationStatus,
      "fi",
      "stat -c %d:%i . >/dev/null",
      'for tool in mv rm rmdir; do command -v "$tool" >/dev/null || exit 1; done',
      "umask 077",
      `set -- ${stage} "$2" "$3"`,
      'mkdir "$1"',
      'stamp "$@"',
    ]);
    if (reserved === "verified" || reserved === "occupied") {
      return reserved;
    }
    const reservation = evidence(withoutDirectoryCtime(reserved));
    if (reservation.removed !== paths.length) {
      throw new Error("OpenShell could not reserve an empty directory for a skill");
    }
    const save = async (inventory: string) => {
      const pending = id + "-" + inventory;
      try {
        await checkpoint(pending);
      } catch (error) {
        await retire(pending, true);
        throw error;
      }
      return pending;
    };
    await save(reservation.root);
    const staged = await run([
      ...verify(0),
      ...stamp,
      "umask 077",
      `set -- ${stage} "$2" "$3"`,
      'actual=$(stamp "$@") || exit 1',
      `test "$actual" = ${shellEscape(reserved.trimEnd())} || exit 1`,
      'owner=$(stat -c %d:%i "$1")',
      "(",
      'test ! -L "$1"',
      'cd "$1"',
      'at_target "$@" && test "$owner" = "$(stat -c %d:%i .)" || exit 1',
      "set -C",
      ...write,
      ")",
      'verify "$@" || exit 1',
      'stamp "$@" "$owner"',
    ]).catch((cause: unknown) => {
      throw new Error(
        `OpenShell could not stage the skill. Check ${path.posix.join(path.posix.dirname(target), stage)} for incomplete files.`,
        { cause },
      );
    });
    if (evidence(withoutDirectoryCtime(staged)).root !== reservation.root) {
      throw new Error("OpenShell skill directory changed during staging");
    }
    const pending = await save(retirementReceipt(staged));
    const published = await run([
      ...verify(0),
      ...stamp,
      `stage=${stage}`,
      'verify "$stage" "$2" "$3" || exit 1',
      'actual=$(stamp "$stage" "$2" "$3") || exit 1',
      `test "$actual" = ${shellEscape(staged.trimEnd())} || exit 1`,
      'check_root "$@" || exit 1',
      'if ! test -e "$1" && ! test -L "$1"; then',
      '  mv -nT "$stage" "$1" || test -e "$1" || test -L "$1" || exit 1',
      "fi",
      'if test -e "$stage" || test -L "$stage"; then',
      ...destinationStatus,
      "fi",
      'verify "$@" || exit 1',
      'stamp "$@"',
    ]);
    if (published === "verified" || published === "occupied") {
      await retire(pending, true);
      return published;
    }
    if (withoutDirectoryCtime(published) !== withoutDirectoryCtime(staged)) {
      throw new Error("OpenShell skill changed during publication");
    }
    return { created: retirementReceipt(published) };
  };
  return { publish, retire };
}
