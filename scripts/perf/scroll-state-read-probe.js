// Diagnostic-only init script for warm-reload-proof.ts --init-script.
// Count native reads without issuing additional geometry or style queries.
(() => {
  if (window !== window.top) {
    return;
  }
  const reads = new WeakMap();
  const sites = new Map();
  let sequence = 0;
  let probe = window.__warmReloadProof;
  let overflow = false;
  const counts = { scrollWidth: 0, clientWidth: 0, getComputedStyle: 0 };
  const attach = (value) => {
    probe = value;
    if (value) {
      Object.defineProperty(value, "scrollStateReads", {
        enumerable: true,
        get: () => ({ counts, sites: [...sites.values()], overflow, diagnosticOnly: true }),
      });
    }
  };
  // Init scripts may run in either order; attach to the harness-owned report
  // whether its probe exists already or is installed after this script.
  Object.defineProperty(window, "__warmReloadProof", {
    configurable: true,
    get: () => probe,
    set: attach,
  });
  attach(probe);
  for (const key of ["scrollWidth", "clientWidth"]) {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, key);
    if (!descriptor?.get || !descriptor.configurable) {
      throw new Error(`Cannot observe native ${key}`);
    }
    const read = descriptor.get;
    Object.defineProperty(Element.prototype, key, {
      ...descriptor,
      get() {
        const value = Reflect.apply(read, this, []);
        if (!probe?.stopped) {
          counts[key]++;
          const entry = reads.get(this) ?? {};
          entry[key] = { value, sequence: ++sequence };
          reads.set(this, entry);
        }
        return value;
      },
    });
  }
  const getStyle = window.getComputedStyle;
  window.getComputedStyle = function (...args) {
    if (!probe?.stopped) {
      counts.getComputedStyle++;
      const entry = reads.get(args[0]);
      if (
        entry?.scrollWidth?.sequence === sequence - 1 &&
        entry?.clientWidth?.sequence === sequence
      ) {
        // This stack collection perturbs timings. Only operation counts from
        // this diagnostic run may be compared; time acceptance runs omit it.
        const stack = new Error().stack?.split("\n").slice(2, 5).join("\n") ?? "unknown";
        let site = sites.get(stack);
        if (!site && sites.size < 32) {
          site = { stack, calls: 0, fitting: 0, overflowing: 0 };
          sites.set(stack, site);
        }
        if (site) {
          site.calls++;
          if (entry.scrollWidth.value <= entry.clientWidth.value + 1) {
            site.fitting++;
          } else {
            site.overflowing++;
          }
        } else {
          overflow = true;
        }
      }
      sequence++;
    }
    return Reflect.apply(getStyle, this, args);
  };
})();
