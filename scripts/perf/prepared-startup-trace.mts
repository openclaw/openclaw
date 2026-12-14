import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { syncBuiltinESMExports } from "node:module";

type Span = { name: string; startMs: number; elapsedMs: number; children: Span[] };

/** Synthetic owner harness only: observe existing operations without changing their inputs. */
export function createPreparedStartupTrace() {
  const active = new AsyncLocalStorage<Span>();
  const spans: Span[] = [];
  const origin = performance.now();
  const start = (name: string): Span => {
    const span = { name, startMs: performance.now() - origin, elapsedMs: 0, children: [] };
    (active.getStore()?.children ?? spans).push(span);
    return span;
  };
  const measure = async <T,>(name: string, run: () => Promise<T>): Promise<T> => {
    const span = start(name);
    try {
      return await active.run(span, run);
    } finally {
      span.elapsedMs = performance.now() - origin - span.startMs;
    }
  };
  const git = channel("openclaw.git.operation");
  const onGit = (message: unknown) => {
    // This private diagnostics producer publishes only these bounded timing fields.
    const event = message as { operation: string; elapsedMs: number };
    const span = start(event.operation);
    span.startMs -= event.elapsedMs;
    span.elapsedMs = event.elapsedMs;
  };
  git.subscribe(onGit);
  const spawn = childProcess.spawn;
  childProcess.spawn = new Proxy(spawn, {
    apply(target, receiver, args: Parameters<typeof spawn>) {
      const argv = args[1];
      const command = typeof args[0] === "string" ? args[0].split(/[\\/]/u).at(-1) : "child";
      const verb =
        command === "git" && Array.isArray(argv)
          ? argv.find(
              (arg, index) =>
                !arg.startsWith("-") && (index === 0 || !["-c", "-C"].includes(argv[index - 1])),
            )
          : undefined;
      const span = start(`spawn ${command}${verb ? ` ${verb}` : ""}`);
      const child: ReturnType<typeof spawn> = Reflect.apply(target, receiver, args);
      child.once("close", () => {
        span.elapsedMs = performance.now() - origin - span.startMs;
      });
      return child;
    },
  });
  syncBuiltinESMExports();
  return {
    measure,
    wrap(owner: object, key: PropertyKey, name: string) {
      const method: unknown = Reflect.get(owner, key);
      if (typeof method !== "function") {
        throw new Error(`Cannot observe ${name}`);
      }
      Object.defineProperty(owner, key, {
        configurable: true,
        value: new Proxy(method, {
          apply: (target, receiver, args) =>
            measure(name, () => Reflect.apply(target, receiver, args)),
        }),
      });
    },
    reset() {
      spans.length = 0;
    },
    snapshot: () => structuredClone(spans),
    includeReceipts(
      receipts: Array<{
        name: string;
        startMs: number;
        elapsedMs: number;
        contentHashCount?: number;
        memoHitCount?: number;
        statCount?: number;
        statements?: number;
      }>,
    ) {
      for (const receipt of receipts) {
        const span = {
          ...receipt,
          startMs: receipt.startMs - performance.timeOrigin - origin,
          children: [],
        };
        const containers: Span[] = [];
        const visit = (candidate: Span) => {
          if (
            candidate.startMs <= span.startMs &&
            candidate.startMs + candidate.elapsedMs >= span.startMs + span.elapsedMs
          ) {
            containers.push(candidate);
            candidate.children.forEach(visit);
          }
        };
        spans.forEach(visit);
        const parent = containers.toSorted((left, right) => left.elapsedMs - right.elapsedMs)[0];
        (parent?.children ?? spans).push(span);
      }
    },
    print() {
      const print = (span: Span, depth: number) => {
        console.error(`${"  ".repeat(depth)}${span.name}: ${span.elapsedMs.toFixed(3)} ms`);
        span.children.forEach((child) => print(child, depth + 1));
      };
      spans.forEach((span) => print(span, 0));
    },
    close() {
      git.unsubscribe(onGit);
      childProcess.spawn = spawn;
      syncBuiltinESMExports();
    },
  };
}
