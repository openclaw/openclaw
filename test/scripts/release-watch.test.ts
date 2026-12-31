import { describe, expect, it, vi } from "vitest";
import { runReleaseWatch } from "../../scripts/release-watch.mts";

const repo = "openclaw/openclaw";
const tag = "v2026.11.5-beta.1";
const tooling = { head_branch: "release-publish/bbbbbbbbbbbb-7", head_sha: "b".repeat(40) };
const at = (minute: number) => `2026-11-04T03:${String(minute).padStart(2, "0")}:00Z`;
const run = (id: number, file: string, title: string, fields: object = {}) => ({
  id,
  run_attempt: 1,
  path: `.github/workflows/${file}`,
  event: "workflow_dispatch",
  actor: { login: "github-actions[bot]" },
  display_title: title,
  status: "completed",
  conclusion: "success",
  created_at: at(5),
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
  ...tooling,
  ...fields,
});
const parentTitle = (file: string, parent = "900/2") => `${file} [${tag}] publish parent=${parent}`;
const parent = run(900, "openclaw-release-publish.yml", "OpenClaw Release Publish", {
  run_attempt: 2,
  actor: { login: "release-manager" },
  repository: { full_name: repo },
  conclusion: "failure",
  created_at: at(0),
  updated_at: at(30),
});
const runs = [
  run(901, "plugin-npm-release.yml", `Plugin NPM Release [default] ${"c".repeat(40)}`),
  run(950, "plugin-npm-release.yml", `Plugin NPM Release [default] ${"c".repeat(40)}`, {
    created_at: at(45),
  }),
  run(951, "plugin-npm-release.yml", `Plugin NPM Artifact Preflight [default] ${"c".repeat(40)}`),
  run(902, "plugin-clawhub-release.yml", parentTitle("plugin-clawhub-release.yml")),
  run(952, "plugin-clawhub-release.yml", parentTitle("plugin-clawhub-release.yml", "900/1")),
  run(903, "plugin-clawhub-new.yml", parentTitle("plugin-clawhub-new.yml"), {
    head_branch: "main",
    head_sha: "d".repeat(40),
    status: "waiting",
    conclusion: null,
  }),
  run(904, "openclaw-npm-release.yml", parentTitle("openclaw-npm-release.yml")),
  run(953, "openclaw-npm-release.yml", parentTitle("openclaw-npm-release.yml"), {
    head_sha: "e".repeat(40),
  }),
];
const job = (id: number, name: string, conclusion: string) => ({
  id,
  name,
  status: "completed",
  conclusion,
  html_url: `job-${id}`,
});
const jobs: Record<string, object[]> = {
  904: [
    job(1, "publish_openclaw_npm", "success"),
    job(2, "Notify Windows of published Gateway packages", "failure"),
  ],
};

function respond(endpoint: string): unknown {
  const [, file] = /\/workflows\/([^/]+)\/runs\?/u.exec(endpoint) ?? [];
  if (file) {
    return { workflow_runs: runs.filter((entry) => entry.path.endsWith(`/${file}`)) };
  }
  const id = /\/runs\/(\d+)/u.exec(endpoint)?.[1] ?? "";
  if (endpoint.endsWith("/pending_deployments")) {
    return id === "903"
      ? [
          {
            environment: { id: 7, name: "clawhub-plugin-bootstrap" },
            current_user_can_approve: true,
          },
        ]
      : [];
  }
  if (endpoint.includes("/jobs?")) {
    const list = jobs[id] ?? [];
    return { total_count: list.length, jobs: list };
  }
  return [parent, ...runs].find((entry) => String(entry.id) === id);
}

describe("release:watch", () => {
  it("discovers the parent's own children and reports child gates and failed jobs", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const runner = vi.fn(async (_bin: string, args: string[]) => ({
      stdout: JSON.stringify(respond(args[1] ?? "")),
      stderr: "",
      exitCode: 0,
    }));
    const options = {
      run: "900",
      repo,
      once: true,
      json: true,
      pollSeconds: 1,
      timeoutSeconds: 60,
    };
    await expect(runReleaseWatch(options, runner)).resolves.toBe(1);
    const snapshot = JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
    expect(snapshot.children.map((child: { id: string }) => child.id)).toEqual([
      "901",
      "902",
      "903",
      "904",
    ]);
    expect(snapshot).toMatchObject({
      state: "attention",
      pendingApprovals: [{ runId: "903", environment: "clawhub-plugin-bootstrap" }],
      failedRuns: [{ id: "900", conclusion: "failure" }],
      failedJobs: [{ runId: "904", name: "Notify Windows of published Gateway packages" }],
    });
    expect(runner.mock.calls.every(([bin, args]) => bin === "gh" && args.length === 2)).toBe(true);
  });

  it.each([
    [20, false, "human release manager"],
    [5, false, "expires soon"],
    [0, false, "do not approve"],
    [0, true, "approve pending gates now"],
  ] as const)(
    "reports approval expiry with %i minutes left (activation=%s)",
    async (minutes, activation, advice) => {
      const print = vi
        .spyOn(console, "log")
        .mockImplementation(() => {})
        .mockClear();
      const expiry = new Date(Date.now() + minutes * 60_000).toISOString();
      const waiting = { status: "waiting", conclusion: null };
      const publisher = job(9, "Publish plugins, then OpenClaw", "success");
      const list = [
        {
          ...job(8, "Resolve release target", "success"),
          steps: [{ name: `Initial fast-track approval expires ${expiry}`, conclusion: "success" }],
        },
        activation ? publisher : { ...publisher, ...waiting },
      ];
      if (activation) {
        list.push({
          ...job(10, "Approve verified GitHub release activation", "success"),
          ...waiting,
        });
      }
      const base = `repos/${repo}/actions/runs/900`;
      const responses: Record<string, unknown> = {
        [base]: { ...parent, run_attempt: 1, ...waiting },
        [`${base}/pending_deployments`]: [
          { environment: { id: 1, name: "npm-release" }, current_user_can_approve: true },
        ],
        [`${base}/attempts/1/jobs?per_page=100&page=1`]: { total_count: list.length, jobs: list },
      };
      const options = {
        run: "900",
        repo,
        once: true,
        json: false,
        pollSeconds: 1,
        timeoutSeconds: 60,
      };
      const status = await runReleaseWatch(options, async (_bin, args) => ({
        stdout: JSON.stringify(responses[args[1]!] ?? { workflow_runs: [] }),
        stderr: "",
        exitCode: 0,
      }));
      expect(status).toBe(1);
      const output = print.mock.calls.flat().join("\n");
      expect(output).toContain(advice);
      expect(output.includes(expiry)).toBe(!activation);
      expect(output.includes("approve pending gates now")).toBe(activation);
    },
  );

  it("distinguishes duplicate Docker approval from ordinary publication in watcher advice", async () => {
    const print = vi
      .spyOn(console, "log")
      .mockImplementation(() => {})
      .mockClear();
    const base = `repos/${repo}/actions/runs/900`;
    const responses: Record<string, unknown> = {
      [base]: { ...parent, status: "waiting", conclusion: null },
      [`${base}/pending_deployments`]: [
        { environment: { id: 1, name: "docker-release" }, current_user_can_approve: true },
      ],
      [`${base}/attempts/2/jobs?per_page=100&page=1`]: { total_count: 0, jobs: [] },
    };
    const status = await runReleaseWatch(
      { run: "900", repo, once: true, json: false, pollSeconds: 1, timeoutSeconds: 60 },
      async (_bin, args) => ({
        stdout: JSON.stringify(responses[args[1]!] ?? { workflow_runs: [] }),
        stderr: "",
        exitCode: 0,
      }),
    );
    expect(status).toBe(1);
    const output = print.mock.calls.flat().join("\n");
    expect(output).toContain(
      "leave the duplicate docker-release gate waiting until the closeout manifest is recorded",
    );
    expect(output).toContain("Approve ordinary Docker");
    expect(output).not.toContain("approve pending gates now");
  });

  it("tells the operator to approve pending gates in text output", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const runner = vi.fn(async (_bin: string, args: string[]) => ({
      stdout: JSON.stringify(respond(args[1] ?? "")),
      stderr: "",
      exitCode: 0,
    }));
    const options = {
      run: "900",
      repo,
      once: true,
      json: false,
      pollSeconds: 1,
      timeoutSeconds: 60,
    };
    await expect(runReleaseWatch(options, runner)).resolves.toBe(1);
    const lines = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(lines).toContain(
      "next: approve pending gates now with pnpm release:approve or the pending_deployments API; only a fast-track publish run's initial npm-release gate waits for a human release manager.",
    );
  });
});
