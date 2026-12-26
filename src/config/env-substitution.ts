import { isPlainObject } from "../infra/plain-object.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { parseEnvTemplateSecretRef } from "./types.secrets.js";

const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

const DEFAULT_VALUE_OPERATOR = ":-";

export class MissingEnvVarError extends Error {
  constructor(
    public readonly varName: string,
    public readonly configPath: string,
  ) {
    super(`Missing env var "${varName}" referenced at config path: ${configPath}`);
    this.name = "MissingEnvVarError";
  }
}

export type EnvTemplateToken = {
  kind: "escaped" | "substitution";
  name: string;
  defaultValue?: string;
};

export function renderEnvTemplateToken(token: EnvTemplateToken): string {
  return token.defaultValue === undefined
    ? `\${${token.name}}`
    : `\${${token.name}${DEFAULT_VALUE_OPERATOR}${token.defaultValue}}`;
}

export function scanEnvTemplateTokens(value: string): EnvTemplateToken[] {
  return Array.from(iterateEnvTemplateTokens(value), (token) => ({
    kind: token.kind,
    name: token.name,
    defaultValue: token.defaultValue,
  }));
}

function* iterateEnvTemplateTokens(
  value: string,
): Generator<EnvTemplateToken & { start: number; end: number }> {
  for (let index = value.indexOf("$"); index !== -1; index = value.indexOf("$", index + 1)) {
    const escaped = value[index + 1] === "$" && value[index + 2] === "{";
    if (!escaped && value[index + 1] !== "{") {
      continue;
    }
    const start = index + (escaped ? 3 : 2);
    const end = value.indexOf("}", start);
    if (end === -1) {
      continue;
    }
    const body = value.slice(start, end);
    const operatorIndex = body.indexOf(DEFAULT_VALUE_OPERATOR);
    const name = operatorIndex === -1 ? body : body.slice(0, operatorIndex);
    const defaultValue =
      operatorIndex === -1 ? undefined : body.slice(operatorIndex + DEFAULT_VALUE_OPERATOR.length);
    if (
      !ENV_VAR_NAME_PATTERN.test(name) ||
      defaultValue?.includes("$") ||
      defaultValue?.includes("{")
    ) {
      continue;
    }
    yield { kind: escaped ? "escaped" : "substitution", name, defaultValue, start: index, end };
    index = end;
  }
}

export type EnvSubstitutionWarning = {
  varName: string;
  configPath: string;
};

type SubstituteOptions = {
  onMissing?: (warning: EnvSubstitutionWarning) => void;
  onPendingEnvSecretRef?: (id: string, configPath: string) => void;
  onResolvedEnvSecretRef?: (id: string, configPath: string) => void;
  onEnvTemplateRef?: (id: string, configPath: string) => void;
};

function substituteString(
  value: string,
  env: NodeJS.ProcessEnv,
  configPath: string,
  opts?: SubstituteOptions,
): string {
  if (!value.includes("$")) {
    return value;
  }

  const authoredRef = parseEnvTemplateSecretRef(value);
  if (authoredRef && !containsEnvVarReference(value)) {
    opts?.onPendingEnvSecretRef?.(authoredRef.id, configPath);
  }
  const chunks: string[] = [];
  let end = 0;
  for (const token of iterateEnvTemplateTokens(value)) {
    chunks.push(value.slice(end, token.start));
    end = token.end + 1;
    if (token.kind === "escaped") {
      chunks.push(renderEnvTemplateToken(token));
      continue;
    }
    opts?.onEnvTemplateRef?.(token.name, configPath);
    const envValue = env[token.name];
    if (envValue === undefined || envValue === "") {
      if (token.defaultValue !== undefined) {
        chunks.push(token.defaultValue);
        continue;
      }
      if (opts?.onMissing) {
        opts.onMissing({ varName: token.name, configPath });
        if (authoredRef?.id === token.name) {
          opts.onPendingEnvSecretRef?.(token.name, configPath);
        }
        chunks.push(renderEnvTemplateToken(token));
        continue;
      }
      throw new MissingEnvVarError(token.name, configPath);
    }
    if (authoredRef?.id === token.name) {
      opts?.onResolvedEnvSecretRef?.(token.name, configPath);
    }
    chunks.push(envValue);
  }
  chunks.push(value.slice(end));

  return chunks.join("");
}

export function containsEnvVarReference(value: string): boolean {
  for (const token of iterateEnvTemplateTokens(value)) {
    if (token.kind === "substitution") {
      return true;
    }
  }
  return false;
}

export function resolveConfigEnvVars(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  opts?: SubstituteOptions,
): unknown {
  const pending: Array<() => boolean> = [];
  const visit = (current: unknown, currentPath: string): unknown => {
    if (typeof current === "string") {
      return substituteString(current, env, currentPath, opts);
    }
    if (Array.isArray(current)) {
      const length = current.length;
      const result: unknown[] = [];
      result.length = length;
      let index = 0;
      pending.push(() => {
        while (index < length) {
          const key = index++;
          if (key in current) {
            result[key] = visit(current[key], `${currentPath}[${key}]`);
            return true;
          }
        }
        return false;
      });
      return result;
    }
    if (isPlainObject(current)) {
      const result: Record<string, unknown> = {};
      const entries = Object.entries(current)[Symbol.iterator]();
      pending.push(() => {
        const entry = entries.next();
        if (entry.done) {
          return false;
        }
        const [key, child] = entry.value;
        result[key] = visit(child, appendConfigPathSegment(currentPath, key));
        return true;
      });
      return result;
    }
    return current;
  };
  const result = visit(value, "");
  for (let next = pending.at(-1); next; next = pending.at(-1)) {
    if (!next()) {
      pending.pop();
    }
  }
  return result;
}
