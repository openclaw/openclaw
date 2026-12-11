import { request } from "node:http";
import { isAbsolute } from "node:path";

const MAX_CATALOG_ENTRIES = 1_000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4_096;
const MAX_RANKED_IDS = 20;
const DEADLINE_MS = 250;

/** Rank eligible metadata by opaque ID through an opt-in, operator-owned local service. */
export async function rankInstalledSkillMetadata<T extends { name: string; description: string }>(
  skills: readonly T[],
  query: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const socketPath = process.env.OPENCLAW_SEMANTIC_SKILLS_SOCKET;
  if (
    !socketPath ||
    !isAbsolute(socketPath) ||
    !skills.length ||
    skills.length > MAX_CATALOG_ENTRIES
  ) {
    return [];
  }
  const catalog = skills.map(({ name, description }, index) => ({
    id: String(index),
    name,
    description,
  }));
  const byId = new Map(catalog.map(({ id }, index) => [id, skills[index]!]));
  const body = JSON.stringify({ version: 1, query, catalog });
  const length = Buffer.byteLength(body);
  if (length > MAX_REQUEST_BYTES) {
    return [];
  }
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: "/v1/rank",
          method: "POST",
          agent: false,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: { "Content-Type": "application/json", "Content-Length": length },
        },
        (res) => {
          if (res.statusCode !== 200) {
            req.destroy(new Error("Skill ranking unavailable"));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_RESPONSE_BYTES) {
              req.destroy(new Error("Skill ranking response exceeds its budget"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    const response = JSON.parse(raw) as { version?: unknown; ids?: unknown } | null;
    const ids = response?.ids;
    if (
      response?.version !== 1 ||
      !Array.isArray(ids) ||
      ids.length > MAX_RANKED_IDS ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || !byId.has(id))
    ) {
      return [];
    }
    return ids.map((id) => byId.get(id)!);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}
