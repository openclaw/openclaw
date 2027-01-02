import { createHash } from "node:crypto";
import path from "node:path";
import { shellEscape } from "openclaw/plugin-sdk/sandbox";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function prepareOpenShellSkillRetirement({
  runtime,
  target,
  files,
  directories,
  verify,
  run,
}: {
  runtime: string;
  target: string;
  files: readonly { path: string; sha256: string; executable: boolean }[];
  directories: ReadonlySet<string>;
  verify: (removed: number) => string[];
  run: (lines: string[]) => Promise<string>;
}) {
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
    "stat -c '%d:%i:%f:%u:%g|%h:%s:%y' . || exit 1",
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
  const retire = async (receipt: string): Promise<"verified" | "occupied"> => {
    const held = `.retiring-${fingerprint(receipt)}`;
    const deleting = held + "-d";
    const snapshot = await run([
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
      'if ! verify "$@"; then printf occupied; exit 0; fi',
      'stamp "$@"',
    ]);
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
        entries.length !== paths.length ||
        current.root !== root ||
        current.entries.some((entry, index) => entry !== entries[removed + index]) ||
        ((!resuming || removed === 0) && fingerprint(movedState) !== detached)
      ) {
        throw retained();
      }
    } else if (state === "occupied" || retirementReceipt(state) !== receipt) {
      return "occupied";
    }
    const changed = moved ? "retained" : "occupied";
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
  return { stamp, receipt: retirementReceipt, retire };
}
