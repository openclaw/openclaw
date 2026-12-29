export const LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON = `
import json, os, stat, sys
root = sys.argv[1]
try:
    root_stat = os.lstat(root)
except FileNotFoundError:
    print(json.dumps({"status": "absent"}))
    sys.exit(0)
except OSError:
    sys.exit(1)
if stat.S_ISLNK(root_stat.st_mode) or not stat.S_ISDIR(root_stat.st_mode):
    sys.exit(1)
# ECMAScript WhiteSpace + LineTerminator, not Python's broader whitespace set.
js_trim = "".join(map(chr, (9, 10, 11, 12, 13, 32, 160, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)))
exclude_top = {"hooks", "git-hooks", ".git"}
entries = []
def incomplete(relative):
    entries.append({"type": "unrepresentable", "path": relative})

def owned_stage(full):
    owner = os.path.join(full, ".openclaw-mirror-owner")
    try:
        if not stat.S_ISDIR(os.lstat(owner).st_mode):
            return False
        marker = os.lstat(os.path.join(owner, ".git"))
        return stat.S_ISREG(marker.st_mode) and marker.st_size == 0
    except FileNotFoundError:
        return False

def walk(directory, relative, top):
    try:
        names = sorted(os.listdir(directory), key=os.fsencode)
    except OSError:
        if top:
            sys.exit(1)
        incomplete(relative)
        return
    for name in names:
        lower = name.strip(js_trim).lower() if top else name.lower()
        if (top and lower in exclude_top) or (not top and lower == ".git"):
            continue
        full = os.path.join(directory, name)
        rel = name if not relative else relative + "/" + name
        try:
            entry_stat = os.lstat(full)
            is_dir = stat.S_ISDIR(entry_stat.st_mode)
            if is_dir:
                if owned_stage(full):
                    continue
            elif not stat.S_ISREG(entry_stat.st_mode):
                continue
        except OSError:
            incomplete(rel if name.isascii() else relative)
            continue
        try:
            name.encode("utf-8")
        except UnicodeEncodeError:
            incomplete(relative)
            continue
        entries.append({"type": "d" if is_dir else "f", "path": rel})
        if is_dir:
            walk(full, rel, False)
walk(root, "", True)
entries.sort(key=lambda entry: entry["path"].encode("utf-8"))
print(json.dumps({"status": "entries", "entries": entries}, separators=(",", ":")))
`;
