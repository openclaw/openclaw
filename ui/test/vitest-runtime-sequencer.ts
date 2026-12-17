import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BaseSequencer,
  type TestSequencer,
  type TestSpecification,
  type Vitest,
} from "vitest/node";
import { loadPatternListFromEnv } from "../../test/vitest/vitest.pattern-file.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

async function readSchedulingEnvironment(file: TestSpecification) {
  const source = await readFile(file.moduleId, "utf8").catch(() => "");
  const name =
    source.match(/@(?:vitest|jest)-environment\s+([\w-]+)\b/u)?.[1] ??
    (file.project.config.environment || "node");
  let optionsJson = source.match(/@(?:vitest|jest)-environment-options\s+(.+)/u)?.[1];
  if (optionsJson?.endsWith("*/")) {
    optionsJson = optionsJson.slice(0, -2);
  }
  const options: unknown = JSON.parse(optionsJson || "null");
  return { name, options: options || null, pool: file.pool };
}

export class UiRuntimePartitionSequencer extends BaseSequencer {
  private readonly nativeOrder?: TestSequencer;

  constructor(ctx: Vitest, nativeOrder?: TestSequencer) {
    super(ctx);
    this.nativeOrder = nativeOrder;
    if (nativeOrder && ctx.getSeed() === null) {
      ctx.logger.log(`[ui-runtime] file shuffle seed: ${ctx.config.sequence.seed}`);
    }
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const included = loadPatternListFromEnv("OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE");
    const selected = included && new Set(included);
    const selectedFiles = selected
      ? files.filter((file) =>
          selected.has(path.relative(repoRoot, file.moduleId).replaceAll("\\", "/")),
        )
      : files;
    if (selected && files.length > 0 && selectedFiles.length === 0) {
      this.ctx.config.passWithNoTests = true;
      console.log("[ui-runtime] native shard has no files for this runtime partition");
    }
    if (this.nativeOrder) {
      // eslint-disable-next-line unicorn/no-array-sort -- TestSequencer.sort is Vitest's ordering API.
      return this.nativeOrder.sort(selectedFiles);
    }
    // eslint-disable-next-line unicorn/no-array-sort -- BaseSequencer.sort is Vitest's ordering API.
    const sorted = await super.sort(selectedFiles);
    const projects = new Map<TestSpecification["project"], TestSpecification[]>();
    for (const file of sorted) {
      const projectFiles = projects.get(file.project) ?? [];
      projectFiles.push(file);
      projects.set(file.project, projectFiles);
    }
    const grouped = await Promise.all(
      [...projects.values()].map(async (projectFiles) => {
        if (
          projectFiles.some(
            (file) =>
              file.project.config.isolate ||
              (file.pool !== "threads" && file.pool !== "forks") ||
              this.ctx.cache.getFileTestResults(
                `${file.project.name}:${path.relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/")}`,
              ),
          )
        ) {
          return projectFiles;
        }
        const environments = await Promise.all(projectFiles.map(readSchedulingEnvironment));
        const groups: Array<{
          environment: (typeof environments)[number];
          files: TestSpecification[];
        }> = [];
        for (const [index, file] of projectFiles.entries()) {
          const environment = environments[index]!;
          const group = groups.find((candidate) =>
            isDeepStrictEqual(candidate.environment, environment),
          );
          if (group) {
            group.files.push(file);
          } else {
            groups.push({ environment, files: [file] });
          }
        }
        const targetBatchSize = 96;
        const rounds = Math.ceil(
          Math.max(...groups.map((group) => group.files.length)) / targetBatchSize,
        );
        const interleaved: TestSpecification[] = [];
        for (let round = 0; round < rounds; round++) {
          for (const { files: groupFiles } of groups) {
            const start = Math.ceil((round * groupFiles.length) / rounds);
            const end = Math.ceil(((round + 1) * groupFiles.length) / rounds);
            interleaved.push(...groupFiles.slice(start, end));
          }
        }
        return interleaved;
      }),
    );
    return grouped.flat();
  }
}
