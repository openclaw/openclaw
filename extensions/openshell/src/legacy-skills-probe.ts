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
exclude_top = {"hooks", "git-hooks", ".git"}
entries = []
def walk(directory, relative, top):
    try:
        names = sorted(os.listdir(directory), key=os.fsencode)
    except OSError:
        sys.exit(1)
    for name in names:
        try:
            name = os.fsencode(name).decode("utf-8")
        except UnicodeDecodeError:
            entries.append({"type": "unrepresentable", "path": relative})
            continue
        lower = name.strip().lower() if top else name.lower()
        if (top and lower in exclude_top) or (not top and lower == ".git"):
            continue
        full = os.path.join(directory, name)
        rel = name if not relative else relative + "/" + name
        try:
            entry_stat = os.lstat(full)
        except OSError:
            sys.exit(1)
        if stat.S_ISLNK(entry_stat.st_mode):
            continue
        if stat.S_ISDIR(entry_stat.st_mode):
            owner = os.path.join(full, ".openclaw-mirror-owner")
            marker = os.path.join(owner, ".git")
            owner_is_dir = False
            marker_stat = None
            try:
                owner_stat = os.lstat(owner)
                owner_is_dir = stat.S_ISDIR(owner_stat.st_mode)
            except FileNotFoundError:
                owner_is_dir = False
            except OSError:
                sys.exit(1)
            if owner_is_dir:
                try:
                    marker_stat = os.lstat(marker)
                except FileNotFoundError:
                    marker_stat = None
                except OSError:
                    sys.exit(1)
            if (
                owner_is_dir
                and marker_stat is not None
                and stat.S_ISREG(marker_stat.st_mode)
                and marker_stat.st_size == 0
            ):
                continue
            entries.append({"type": "d", "path": rel})
            walk(full, rel, False)
        elif stat.S_ISREG(entry_stat.st_mode):
            entries.append({"type": "f", "path": rel})
walk(root, "", True)
entries.sort(key=lambda entry: entry["path"].encode("utf-8"))
print(json.dumps({"status": "entries", "entries": entries}, separators=(",", ":")))
`;
