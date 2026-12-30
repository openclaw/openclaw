import type { HeapProfiler, Session } from "node:inspector/promises";

export function startCollectedHeapSampling(session: Session, samplingInterval: number) {
  session.connect();
  return startConnectedHeapSampling(session, samplingInterval);
}

export function startConnectedHeapSampling(session: Session, samplingInterval: number) {
  return session.post("HeapProfiler.startSampling", {
    samplingInterval,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
}

export function sumSampledHeapBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
  return node.selfSize + node.children.reduce((sum, child) => sum + sumSampledHeapBytes(child), 0);
}

export function sumHeapSamples({ profile }: { profile: { samples: { size: number }[] } }): number {
  return profile.samples.reduce((total, sample) => total + sample.size, 0);
}
