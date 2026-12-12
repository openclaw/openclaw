import path from "node:path";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseProjectGitUrl } from "../../projects/project-git-url.js";
import { listStoredProjectRegistry } from "../../projects/project-registry.js";
import { commandError, requireGit, runGit } from "./git.js";
import { capturedSourceGitEnvironment, type CapturedWorktreeSource } from "./source-capture.js";
import { listWorktreeSources } from "./source-store.js";
import type { WorktreeSourceTransport } from "./types.js";

type Transport = Array<[string, string]>;
const transportPattern =
  "^((remote|url|http|credential|protocol|ssh)\\.|core\\.sshcommand$|branch\\..*\\.(remote|merge|pushremote|rebase)$|push\\.default$)";

export async function readTrustedWorktreeTransport(
  root: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
  checkout?: { gitdir: string; root: string },
): Promise<WorktreeSourceTransport> {
  const origin = checkout?.root ?? root;
  const result = await runGit(
    root,
    [
      ...(checkout ? [`--git-dir=${checkout.gitdir}`] : []),
      "config",
      "--includes",
      "--show-scope",
      "--null",
      "--get-regexp",
      transportPattern,
    ],
    options,
  );
  if (result.code !== 0 && result.code !== 1) {
    throw commandError("git config source transport", result);
  }
  const fields = result.stdout.split("\0");
  const rewrites = fields.flatMap((field, index) => {
    if (index % 2 === 0) {
      return [];
    }
    const separator = field.indexOf("\n");
    return separator >= 0 && /^url\..*\.insteadof$/u.test(field.slice(0, separator))
      ? [field.slice(separator + 1)]
      : [];
  });
  const pushRewrites = fields.flatMap((field, index) => {
    const separator = field.indexOf("\n");
    return index % 2 === 1 &&
      separator >= 0 &&
      /^url\..*\.pushinsteadof$/u.test(field.slice(0, separator))
      ? [{ prefix: field.slice(separator + 1), scope: fields[index - 1] }]
      : [];
  });
  const preservePush = new Map<string, Set<"local" | "worktree">>();
  const commonPushUrls = (remote: string) => {
    const urls: string[] = [];
    const aliases = {
      insteadof: new Map<string, string[]>(),
      pushinsteadof: new Map<string, string[]>(),
    };
    for (let index = 0; index + 1 < fields.length; index += 2) {
      if (fields[index] === "worktree") {
        continue;
      }
      const field = fields[index + 1]!;
      const separator = field.indexOf("\n");
      const key = field.slice(0, separator);
      const value = field.slice(separator + 1);
      if (separator < 0) {
        continue;
      }
      if (key === `remote.${remote}.url`) {
        if (value) {
          urls.push(value);
        } else {
          urls.length = 0;
        }
      }
      const rewrite = /^url\.(.*)\.(insteadof|pushinsteadof)$/u.exec(key);
      if (rewrite) {
        const group = aliases[rewrite[2] as keyof typeof aliases];
        group.set(rewrite[1]!, [...(group.get(rewrite[1]!) ?? []), value]);
      }
    }
    const rewrite = (url: string, rules: Map<string, string[]>) => {
      let selected: { prefix: string; base: string } | undefined;
      for (const [base, prefixes] of rules) {
        for (const prefix of prefixes) {
          if (url.startsWith(prefix) && (!selected || prefix.length > selected.prefix.length)) {
            selected = { prefix, base };
          }
        }
      }
      return selected ? selected.base + url.slice(selected.prefix.length) : undefined;
    };
    const pushed = urls.flatMap((url) => {
      const selected = rewrite(url, aliases.pushinsteadof);
      return selected === undefined ? [] : [selected];
    });
    return pushed.length ? pushed : urls.map((url) => rewrite(url, aliases.insteadof) ?? url);
  };
  const entries: WorktreeSourceTransport = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] !== "local" && fields[index] !== "worktree") {
      continue;
    }
    const field = fields[index + 1]!;
    const separator = field.indexOf("\n");
    let key = separator < 0 ? field : field.slice(0, separator);
    let value = separator < 0 ? "true" : field.slice(separator + 1);
    const rewrite = /^url\.(.*)\.(insteadof|pushinsteadof)$/u.exec(key);
    if (
      rewrite?.[1] &&
      !path.isAbsolute(rewrite[1]) &&
      !/^[^/\\]+:/u.test(rewrite[1]) &&
      !rewrite[1].startsWith("~")
    ) {
      const base = path.resolve(origin, rewrite[1]);
      key = `url.${base}${/[\\/]$/u.test(rewrite[1]) ? path.sep : ""}.${rewrite[2]}`;
    }
    if (
      /^remote\..*\.(?:url|pushurl)$/u.test(key) &&
      value &&
      !path.isAbsolute(value) &&
      !/^[^/\\]+:/u.test(value) &&
      !value.startsWith("~") &&
      !rewrites.some((prefix) => value.startsWith(prefix))
    ) {
      const remote = /^remote\.(.*)\.url$/u.exec(key)?.[1];
      if (remote) {
        const matching = pushRewrites
          .filter(({ prefix }) => value.startsWith(prefix))
          .toSorted((left, right) => right.prefix.length - left.prefix.length);
        if (matching.length) {
          const scopes = preservePush.get(remote) ?? new Set<"local" | "worktree">();
          if (fields[index] === "local" && matching.some(({ scope }) => scope !== "worktree")) {
            scopes.add("local");
          }
          if (fields[index] === "worktree" || matching[0]?.scope === "worktree") {
            scopes.add("worktree");
          }
          preservePush.set(remote, scopes);
        }
      }
      value = path.resolve(origin, value);
    }
    entries.push(fields[index] === "worktree" ? [key, value, "worktree", origin] : [key, value]);
  }
  for (const [remote, scopes] of preservePush) {
    const key = `remote.${remote}.pushurl`;
    const explicit = (scope: "local" | "worktree") =>
      fields.some(
        (field, index) =>
          index % 2 === 1 &&
          field.startsWith(`${key}\n`) &&
          (scope === "worktree" || fields[index - 1] !== "worktree"),
      );
    for (const scope of scopes) {
      if (explicit(scope)) {
        continue;
      }
      const urls =
        scope === "local"
          ? commonPushUrls(remote)
          : (
              await requireGit(
                root,
                [
                  ...(checkout ? [`--git-dir=${checkout.gitdir}`] : []),
                  "remote",
                  "get-url",
                  "--push",
                  "--all",
                  "--",
                  remote,
                ],
                options,
              )
            ).split("\n");
      if (scope === "worktree") {
        entries.push([key, "", "worktree", origin]);
      } else if (
        fields.some(
          (field, index) =>
            index % 2 === 1 && fields[index - 1] === "worktree" && field.startsWith(`${key}\n`),
        )
      ) {
        entries.unshift([key, "", "worktree", origin]);
      }
      for (let value of urls) {
        if (
          value &&
          !path.isAbsolute(value) &&
          !/^[^/\\]+:/u.test(value) &&
          !value.startsWith("~")
        ) {
          value = path.resolve(origin, value);
        }
        entries.push(scope === "worktree" ? [key, value, "worktree", origin] : [key, value]);
      }
    }
  }
  return entries;
}

export async function resolveWorktreeTransportAuthority(params: {
  env: NodeJS.ProcessEnv;
  originPath: string;
  projectId?: string;
}): Promise<WorktreeSourceTransport> {
  const [projects, sources] = await Promise.all([
    listStoredProjectRegistry({ env: params.env }),
    listWorktreeSources(params.env),
  ]);
  const project = projects.find((entry) =>
    params.projectId ? entry.id === params.projectId : entry.repoRoot === params.originPath,
  );
  const source = sources
    .filter(
      (entry) =>
        entry.originPath === params.originPath ||
        entry.repoRoot === params.originPath ||
        entry.storagePath === params.originPath,
    )
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .find((entry) => entry.trustedTransport !== undefined || entry.ownership === "host");
  if (source?.trustedTransport !== undefined) {
    return source.trustedTransport;
  }
  const url = project?.originUrl ?? (source?.ownership === "host" ? source.originUrl : undefined);
  return url
    ? [
        ["remote.origin.url", url],
        ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      ]
    : [];
}

export async function configureCapturedWorktreeTransport(params: {
  root: string;
  source: Pick<CapturedWorktreeSource, "transport" | "pushDestinations" | "pushFallback">;
  trusted: WorktreeSourceTransport;
  capturedFrom?: string;
  worktree?: { originPath: string; gitdir?: string };
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const env = capturedSourceGitEnvironment(params.root);
  const options = { baseEnv: env, env, signal: params.signal, beforeRun: params.assertCurrent };
  const trusted: Transport = params.trusted.flatMap((entry) => (entry.length === 2 ? [entry] : []));
  const existing = await runGit(
    params.root,
    ["config", "--includes", "--local", "--null", "--get-regexp", transportPattern],
    options,
  );
  if (existing.code !== 0 && existing.code !== 1) {
    throw commandError("git config retained transport", existing);
  }
  const existingEntries: Transport = existing.stdout.split("\0").flatMap((field) => {
    const separator = field.indexOf("\n");
    return separator < 0 ? [] : [[field.slice(0, separator), field.slice(separator + 1)]];
  });
  const occupied = new Set(existingEntries.map(([key]) => key));
  const entries: Transport = [];
  const scopedAdditions: Transport = [];
  const trustedKeys = new Set(trusted.map(([key]) => key));
  const existingScoped = params.worktree
    ? (
        await readTrustedWorktreeTransport(
          params.root,
          options,
          params.worktree.gitdir
            ? { gitdir: params.worktree.gitdir, root: params.worktree.originPath }
            : undefined,
        )
      ).filter((entry) => entry.length === 4)
    : [];
  const occupiedScoped = new Set(existingScoped.map(([key]) => key));
  const scopedTrusted = params.trusted.filter(
    (entry) =>
      entry.length === 4 &&
      entry[3] === params.worktree?.originPath &&
      !occupiedScoped.has(entry[0]),
  );
  const scopedKeys = new Set([...existingScoped, ...scopedTrusted].map(([key]) => key));
  for (const entry of trusted) {
    if (!occupied.has(entry[0])) {
      entries.push(entry);
    }
  }
  const remoteUrls = new Map<string, string[]>();
  const commonRemoteUrls = new Map<string, string[]>();
  const scopedRemoteNames = new Set(
    [...existingScoped, ...scopedTrusted].flatMap(([key]) => {
      const match = /^remote\.(.+)\.url$/u.exec(key);
      return match ? [match[1]!] : [];
    }),
  );
  for (const [key, value] of [...existingEntries, ...entries]) {
    const match = /^remote\.(.+)\.url$/u.exec(key);
    if (match) {
      commonRemoteUrls.set(match[1]!, [...(commonRemoteUrls.get(match[1]!) ?? []), value]);
    }
  }
  for (const [key, value] of [
    ...existingEntries,
    ...entries,
    ...existingScoped,
    ...scopedTrusted,
  ]) {
    const match = /^remote\.(.+)\.url$/u.exec(key);
    if (match) {
      remoteUrls.set(match[1]!, [...(remoteUrls.get(match[1]!) ?? []), value]);
    }
  }
  const approvedUrls = remoteUrls.get("origin") ?? [];
  const rewrites = [...existingEntries, ...entries, ...existingScoped, ...scopedTrusted]
    .filter(([key]) => /^url\..*\.(?:insteadof|pushinsteadof)$/u.test(key))
    .map(([, value]) => value);
  const destinationRoot = params.worktree?.gitdir ? params.worktree.originPath : params.root;
  const normalizeUrl = (value: string, base: string | undefined, allowRewrite: boolean) => {
    const parsed = parseProjectGitUrl(value)?.url;
    if (parsed) {
      return parsed;
    }
    return base &&
      value &&
      !path.isAbsolute(value) &&
      !/^[^/\\]+:/u.test(value) &&
      !value.startsWith("~") &&
      (!allowRewrite || !rewrites.some((prefix) => value.startsWith(prefix)))
      ? path.resolve(base, value)
      : value;
  };
  const sameUrl = (left: string, right: string) =>
    normalizeUrl(left, params.capturedFrom ?? params.worktree?.originPath, true) ===
    normalizeUrl(right, destinationRoot, true);
  const approved = (value: string) => approvedUrls.find((url) => sameUrl(value, url));
  const commonApproved = (value: string) =>
    commonRemoteUrls.get("origin")?.find((url) => sameUrl(value, url));
  const validRef = async (ref: string) =>
    (await runGit(params.root, ["check-ref-format", ref], options)).code === 0;
  let pending = false;
  const blockedPushRemotes = new Set<string>();
  const disablePushRoute = (key: string) => {
    (params.worktree?.gitdir ? scopedAdditions : entries).push([key, gitNullConfigPath()]);
  };
  const capturedRemoteUrls = new Map<string, string[]>();
  for (const [key, value] of params.source.transport) {
    const match = /^remote\.(.+)\.url$/u.exec(key);
    if (match) {
      capturedRemoteUrls.set(match[1]!, [...(capturedRemoteUrls.get(match[1]!) ?? []), value]);
    }
  }
  for (const [remote, urls] of capturedRemoteUrls) {
    const retained = remoteUrls.get(remote);
    if (
      retained &&
      (retained.length !== urls.length ||
        !urls.every((url, index) => sameUrl(url, retained[index]!)))
    ) {
      pending = true;
      blockedPushRemotes.add(remote);
    }
  }
  const addedAliases: string[] = [];
  for (const [remote, values] of capturedRemoteUrls) {
    if (remoteUrls.has(remote)) {
      continue;
    }
    const approvedValues = values.map(approved);
    if (!approvedValues[0] || !(await validRef(`refs/remotes/${remote}/HEAD`))) {
      pending = true;
      continue;
    }
    const urls = approvedValues.filter((url): url is string => url !== undefined);
    if (urls.length !== values.length) {
      pending = true;
      blockedPushRemotes.add(remote);
    }
    remoteUrls.set(remote, urls);
    const local = values.every((value, index) => !approvedValues[index] || commonApproved(value));
    if (local) {
      commonRemoteUrls.set(remote, urls);
    } else {
      scopedRemoteNames.add(remote);
    }
    (local ? entries : scopedAdditions).push(
      ...urls.map((url): [string, string] => [`remote.${remote}.url`, url]),
    );
    addedAliases.push(remote);
  }
  for (const remote of addedAliases) {
    const key = "remote." + remote + ".fetch";
    if (!occupied.has(key) && !trustedKeys.has(key)) {
      (commonRemoteUrls.has(remote) ? entries : scopedAdditions).push([
        key,
        "+refs/heads/*:refs/remotes/" + remote + "/*",
      ]);
    }
  }
  for (const [key, value] of params.source.transport) {
    if (occupied.has(key) || trustedKeys.has(key) || scopedKeys.has(key)) {
      continue;
    }
    const branch = /^branch\.(.+)\.(remote|merge|pushremote|rebase)$/u.exec(key);
    const pushUrl = /^remote\.(.+)\.pushurl$/u.exec(key);
    if (pushUrl) {
      pending = true;
      blockedPushRemotes.add(pushUrl[1]!);
    } else if (
      key === "remote.pushdefault" ||
      (branch?.[2] === "pushremote" && (await validRef("refs/heads/" + branch[1])))
    ) {
      pending = true;
      disablePushRoute(key);
    } else if (branch && (await validRef("refs/heads/" + branch[1]))) {
      const kind = branch[2];
      if (
        (kind === "remote" &&
          (value === "." ||
            remoteUrls
              .get(value)
              ?.every((url) =>
                remoteUrls.get("origin")?.some((origin) => sameUrl(url, origin)),
              ))) ||
        (kind === "merge" && value.startsWith("refs/heads/") && (await validRef(value))) ||
        (kind === "rebase" && ["true", "false", "merges", "interactive"].includes(value))
      ) {
        (kind === "remote" && value !== "." && !commonRemoteUrls.has(value)
          ? scopedAdditions
          : entries
        ).push([key, value]);
      } else if (kind === "remote") {
        pending = true;
        const pushKey = `branch.${branch[1]}.pushremote`;
        if (!occupied.has(pushKey) && !trustedKeys.has(pushKey) && !scopedKeys.has(pushKey)) {
          disablePushRoute(pushKey);
        }
      }
    }
  }
  for (const [key, value] of entries) {
    await requireGit(params.root, ["config", "--local", "--add", key, value], options);
  }
  if (params.worktree) {
    await configureCapturedWorktreeScopedTransport({
      ...params,
      worktree: params.worktree,
      trusted: [
        ...params.trusted,
        ...scopedAdditions.map(([key, value]): [string, string, "worktree", string] => [
          key,
          value,
          "worktree",
          params.worktree!.originPath,
        ]),
      ],
    });
  }
  for (const [remote, capturedUrls] of params.source.pushDestinations) {
    const key = `remote.${remote}.pushurl`;
    if (
      !remoteUrls.has(remote) ||
      occupied.has(key) ||
      trustedKeys.has(key) ||
      scopedKeys.has(key)
    ) {
      continue;
    }
    const current = await runGit(
      params.root,
      [
        ...(params.worktree?.gitdir ? [`--git-dir=${params.worktree.gitdir}`] : []),
        "remote",
        "get-url",
        "--push",
        "--all",
        "--",
        remote,
      ],
      { signal: params.signal, beforeRun: params.assertCurrent },
    );
    const urls = current.stdout.trim().split("\n");
    if (
      current.code !== 0 ||
      current.termination !== "exit" ||
      urls.length !== capturedUrls.length ||
      !capturedUrls.every(
        (url, index) =>
          normalizeUrl(url, params.capturedFrom ?? params.worktree?.originPath, false) ===
          normalizeUrl(urls[index]!, destinationRoot, false),
      )
    ) {
      pending = true;
      blockedPushRemotes.add(remote);
    }
  }
  for (const remote of blockedPushRemotes) {
    const key = `remote.${remote}.pushurl`;
    if (
      !remoteUrls.has(remote) ||
      occupied.has(key) ||
      trustedKeys.has(key) ||
      scopedKeys.has(key)
    ) {
      continue;
    }
    if (params.worktree && (params.worktree.gitdir || scopedRemoteNames.has(remote))) {
      await configureCapturedWorktreeScopedTransport({
        ...params,
        worktree: params.worktree,
        trusted: [[key, gitNullConfigPath(), "worktree", params.worktree.originPath]],
      });
    } else {
      await requireGit(
        params.root,
        ["config", "--local", "--add", key, gitNullConfigPath()],
        options,
      );
    }
  }
  if (
    params.source.pushFallback &&
    !scopedKeys.has("remote.pushdefault") &&
    (params.worktree?.gitdir ||
      (!occupied.has("remote.pushdefault") && !trustedKeys.has("remote.pushdefault")))
  ) {
    const prefix = params.worktree?.gitdir ? [`--git-dir=${params.worktree.gitdir}`] : [];
    const nativeOptions = { signal: params.signal, beforeRun: params.assertCurrent };
    const configured = await runGit(
      params.root,
      [...prefix, "config", "--get", "remote.pushdefault"],
      nativeOptions,
    );
    if (configured.termination !== "exit" || (configured.code !== 0 && configured.code !== 1)) {
      throw commandError("git config default push destination", configured);
    }
    const remotes = (await requireGit(params.root, [...prefix, "remote"], nativeOptions))
      .split("\n")
      .filter(Boolean);
    const remote =
      configured.code === 0
        ? configured.stdout.trim()
        : remotes.length === 1
          ? remotes[0]!
          : "origin";
    const selected = await runGit(
      params.root,
      [...prefix, "remote", "get-url", "--push", "--all", "--", remote],
      nativeOptions,
    );
    const urls =
      selected.code === 0
        ? selected.stdout.trim().split("\n")
        : configured.code === 0
          ? [remote]
          : [];
    const captured = params.source.pushFallback[1];
    if (
      selected.termination !== "exit" ||
      urls.length !== captured.length ||
      !captured.every(
        (url, index) =>
          normalizeUrl(url, params.capturedFrom ?? params.worktree?.originPath, false) ===
          normalizeUrl(urls[index]!, destinationRoot, false),
      )
    ) {
      pending = true;
      if (params.worktree?.gitdir) {
        await configureCapturedWorktreeScopedTransport({
          ...params,
          worktree: params.worktree,
          trusted: [
            ["remote.pushdefault", gitNullConfigPath(), "worktree", params.worktree.originPath],
          ],
        });
      } else {
        await requireGit(
          params.root,
          ["config", "--local", "remote.pushdefault", gitNullConfigPath()],
          options,
        );
      }
    }
  }
  if (pending) {
    createSubsystemLogger("agents/worktrees").warn(
      "Some legacy Git destinations need host authorization. Review the preserved original configuration, then configure the selected remote from the migrated checkout with git remote add or git remote set-url. If a push destination was withheld, authorize it with git remote set-url --push <remote> <url>, and set branch.<name>.pushRemote or remote.pushDefault to that remote before pushing.",
    );
  }
}

export async function configureCapturedWorktreeScopedTransport(params: {
  root: string;
  worktree: { originPath: string; gitdir?: string };
  trusted: WorktreeSourceTransport;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const entries = params.trusted.filter(
    (entry) => entry.length === 4 && entry[3] === params.worktree.originPath,
  );
  if (!entries.length) {
    return;
  }
  const env = capturedSourceGitEnvironment(params.root);
  const options = { baseEnv: env, env, signal: params.signal, beforeRun: params.assertCurrent };
  const scope = params.worktree.gitdir
    ? ["--file", path.join(params.worktree.gitdir, "config.worktree")]
    : ["--worktree"];
  await requireGit(
    params.root,
    ["config", "--local", "extensions.worktreeConfig", "true"],
    options,
  );
  const existing = await runGit(
    params.root,
    ["config", "--includes", ...scope, "--null", "--get-regexp", transportPattern],
    options,
  );
  if (existing.code !== 0 && existing.code !== 1) {
    throw commandError("git config retained worktree transport", existing);
  }
  const occupied = new Set(
    existing.stdout
      .split("\0")
      .filter(Boolean)
      .map((field) => field.split("\n", 1)[0]!),
  );
  for (const [key, value] of entries) {
    if (!occupied.has(key)) {
      await requireGit(params.root, ["config", ...scope, "--add", key, value], options);
    }
  }
}
