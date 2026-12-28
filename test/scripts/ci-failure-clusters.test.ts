import { expectDefined } from "@openclaw/normalization-core";
import JSZip from "jszip";
import { expect, it, vi } from "vitest";
import { scan } from "../../scripts/ci-failure-clusters.mjs";

const member = "upgrade-survivor/release-update-survivor/downgrade/schema-downgrade.json";
const listing =
  "actions/workflows/ci.yml/runs?event=pull_request&status=failure&created=start..end&per_page=100";
const jobs = (id: number, attempt = 1, page = 1) =>
  `actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
const artifacts = (id: number) =>
  `actions/runs/${id}/artifacts?name=docker-seed-upgrade-survivor-proof`;
const run = (id: number, run_attempt = 1) => ({
  id,
  run_attempt,
  updated_at: "end",
  head_sha: `sha${id}`,
  head_branch: "topic",
  head_repository: { id: 4 },
  pull_requests: [{ number: id, base: { ref: "main" }, head: { ref: "topic", repo: { id: 4 } } }],
});
const job = (id: number, name: string) => ({ id, name, conclusion: "failure" });
function response(body: unknown, code = 200, headers = "") {
  return {
    status: Number(code >= 400),
    stderr: Buffer.alloc(0),
    stdout: Buffer.concat([
      Buffer.from(`HTTP/2 ${code}\n${headers}\r\n`),
      Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)),
    ]),
  };
}

type Reply = [route: string, body: unknown, code?: number, headers?: string];
async function report(runs: ReturnType<typeof run>[], replies: Reply[]) {
  const responses: Reply[] = [
    [listing, { workflow_runs: runs, total_count: runs.length }],
    ...replies,
  ];
  const delays: number[] = [];
  const output: string[] = [];
  const alerts = await scan("start", "end", {
    request(route) {
      const [expected, body, code, headers] = expectDefined(
        responses.shift(),
        `response for ${route}`,
      );
      expect(route).toBe(expected);
      return response(body, code, headers);
    },
    async wait(ms) {
      delays.push(ms);
    },
    print(line) {
      output.push(line);
    },
    warn() {},
  });
  expect(responses).toHaveLength(0);
  return { alerts, delays, output: output.join("\n") };
}

it.skipIf(process.platform === "win32")(
  "matches both Docker jobs on independent PR heads using only the bounded report member",
  async () => {
    const zip = new JSZip();
    zip.file(
      member,
      JSON.stringify({
        scope: "gateway",
        gate: {
          enforced: true,
          result: "failed",
          failures: [{ relativePath: "store.sqlite", message: "schema <changed>" }],
        },
      }),
    );
    zip.file("extra.log", "x".repeat(1_000_001));
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const replies: Reply[] = [];
    for (const [id, name] of [
      [1, "docker-seed-e2e"],
      [2, "docker-seed-e2e-shared"],
    ] as const) {
      replies.push(
        [jobs(id), { jobs: [job(id * 10, name)], total_count: 1 }],
        [artifacts(id), { artifacts: [{ id, expired: false, size_in_bytes: bytes.length }] }],
        [`actions/artifacts/${id}/zip`, bytes],
      );
    }
    const { alerts, output } = await report(
      [run(2), run(1)],
      [
        ...replies,
        [
          "compare/sha1...sha2?per_page=1",
          { status: "diverged", merge_base_commit: { sha: "base" } },
        ],
        ["commits?sha=main&until=end&per_page=1", [{ sha: "main" }]],
        ["compare/base...main?per_page=1", { status: "ahead", merge_base_commit: { sha: "base" } }],
      ],
    );
    expect(alerts).toBe(1);
    expect(output).toContain("[PR 1, job 10]");
    expect(output).toContain("[PR 2, job 20]");
    expect(output).toContain("<pre>gateway &gt; store.sqlite &gt; schema &lt;changed&gt;</pre>");
  },
);

it("skips proof reads for reruns, unrelated jobs and expired artifacts", async () => {
  const { output } = await report(
    [run(2, 2), run(1)],
    [
      [jobs(1), { jobs: [job(10, "docker-seed-e2e")], total_count: 1 }],
      [artifacts(1), { artifacts: [{ expired: true, size_in_bytes: 123 }] }],
      [
        jobs(2, 2),
        {
          jobs: [
            job(20, "docker-seed-e2e"),
            job(21, "docker-seed-e2e-shared"),
            job(22, "other-job"),
          ],
          total_count: 3,
        },
      ],
    ],
  );
  expect(output).toContain("4 failed jobs without a signature");
});

it("discards partial runs after exhausted reads and honors Retry-After on the next run", async () => {
  const { delays, output } = await report(
    [run(2), run(1)],
    [
      [jobs(1), { jobs: [job(10, "checks-node-tests")], total_count: 101 }],
      [
        "check-runs/10/annotations?per_page=100",
        [
          {
            title: "src/x.test.ts > assertion",
            message: "Error: mismatch",
            annotation_level: "failure",
          },
        ],
      ],
      ...Array.from({ length: 3 }, (): Reply => [jobs(1, 1, 2), {}, 502]),
      [jobs(2), {}, 429, "Retry-After: 8\r\n"],
      [jobs(2), { jobs: [], total_count: 0 }],
    ],
  );
  expect(delays).toEqual([1000, 2000, 8000]);
  expect(output).toContain("/actions/runs/1): GitHub HTTP 502");
  expect(output).toContain("No matches confirmed in the available evidence; scan incomplete.");
  expect(output).toContain("1 PR runs scanned; 0 older runs not scanned; 1 unreadable runs.");
});

it.skipIf(process.platform === "win32")(
  "links a run whose Docker proof could not be staged and continues scanning",
  async () => {
    vi.stubEnv("TMPDIR", import.meta.filename);
    try {
      const { output } = await report(
        [run(2), run(1)],
        [
          [jobs(1), { jobs: [job(10, "docker-seed-e2e")], total_count: 1 }],
          [artifacts(1), { artifacts: [{ id: 9, expired: false, size_in_bytes: 1 }] }],
          ["actions/artifacts/9/zip", Buffer.from("x")],
          [jobs(2), { jobs: [], total_count: 0 }],
        ],
      );
      expect(output).toContain("/actions/runs/1): Could not inspect Docker proof ZIP (ENOTDIR)");
      expect(output).toContain("1 PR runs scanned; 0 older runs not scanned; 1 unreadable runs.");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(process.platform === "win32").each([null, { gate: null }])(
  "counts malformed Docker report shapes: %j",
  async (shape) => {
    const zip = new JSZip();
    zip.file(member, JSON.stringify(shape));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    const { output } = await report(
      [run(1)],
      [
        [jobs(1), { jobs: [job(10, "docker-seed-e2e")], total_count: 1 }],
        [artifacts(1), { artifacts: [{ id: 9, expired: false, size_in_bytes: bytes.length }] }],
        ["actions/artifacts/9/zip", bytes],
      ],
    );
    expect(output).toContain("1 malformed job reports");
  },
);
