import type { SamplingProfile } from "../../src/logging/diagnostic-heap-profile.js";

// Node returns individual samples, but @types/node only declares the profile head.
declare module "node:inspector" {
  namespace HeapProfiler {
    interface SamplingHeapProfile {
      samples: SamplingProfile["samples"];
    }
  }
}
