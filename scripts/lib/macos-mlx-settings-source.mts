import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractSync, listSync } from "tar/raw";
import { runWithFailedTrailer } from "./failed-trailer.mts";

await runWithFailedTrailer("macos-mlx-settings-source", () => {
  const [file, cwd] = process.argv.slice(2);
  assert(file && cwd);
  let count = 0;
  let bytes = 0;
  listSync({
    file,
    strict: true,
    onEntry(entry) {
      count++;
      bytes += entry.size;
      assert(count <= 200_000 && bytes <= 2 * 1024 ** 3, "Source export exceeds bound");
      const parts = entry.path.split("/");
      assert(
        !path.isAbsolute(entry.path) && !parts.includes("..") && !parts.includes(".git"),
        "Invalid source path",
      );
      if (entry.type === "SymbolicLink") {
        const link = entry.linkpath;
        assert(link && !path.isAbsolute(link), "Invalid source link");
        const target = path.posix.join(path.posix.dirname(entry.path), link);
        assert(
          target !== ".." && !target.startsWith("../"),
          "Source link escapes its own revision",
        );
      } else {
        assert(entry.type === "Directory" || entry.type === "File", "Unsupported source entry");
      }
    },
  });
  fs.mkdirSync(cwd, { mode: 0o700 });
  extractSync({ file, cwd, strict: true, preserveOwner: false });
});
