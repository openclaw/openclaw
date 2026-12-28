import { assertOperatorModelAllowed } from "../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { requireApiKey } from "../agents/model-auth-runtime-shared.js";
import { parseModelRef } from "../agents/model-selection-normalize.js";
import { completeWithPreparedSimpleCompletionModel } from "../agents/simple-completion-execution.js";
import { acquireSimpleCompletionModelForAgent } from "../agents/simple-completion-runtime.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadConfig } from "../config/io.runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentVoiceConfig } from "../config/zod-schema.agent-voice.js";
import { getChildLogger } from "../logging.js";
import {
  DEFAULT_AGENT_ID,
  normalizeAgentId,
  resolveAgentIdFromSessionKey,
} from "../routing/session-key.js";
import { sanitizeAssistantVisibleText } from "../shared/text/assistant-visible-text.js";

/**
 * Voice pass: the primary model does the work, a second model puts the finished
 * answer into the agent's own wording. Facts, numbers, paths, commands and
 * tool output must survive unchanged; everything else is fail-open.
 */

const log = getChildLogger({ capability: "voice" });

const DEFAULT_BUDGET_MS = 6_000;
const DEFAULT_MAX_REWRITE_CHARS = 1_500;

const VOICE_SYSTEM = `Du formst eine fertige Antwort in einen knappen, klaren Ton um.

Regeln:
- Behalte jede Tatsache, jede Zahl, jeden Pfad, jeden Befehl und jede Werkzeug-Ausgabe wortgleich.
- Erfinde nichts dazu. Keine neuen Zahlen, Namen, Dateien oder Ereignisse.
- Kuerze, statt auszuschmuecken. Keine Floskeln, keine Aufzaehlungs-Listen, wenn es vorher keine waren.
- Antworte in der Sprache der Vorlage.
- Gib ausschliesslich den umformulierten Text zurueck, ohne Vorrede und ohne Anfuehrungszeichen.`;

export type ResolvedVoiceSettings = {
  model: string;
  budgetMs: number;
  maxRewriteChars: number;
};

/** Nach einem Fehlschlag pausiert der Pass, statt jede Antwort erneut zu bremsen. */
const FAILURE_PAUSE_MS = 60_000;
let pauseUntil = 0;

export function resetVoicePause(): void {
  pauseUntil = 0;
}

export function voicePassPaused(now = Date.now()): boolean {
  return now < pauseUntil;
}

type AskModel = (params: {
  cfg: OpenClawConfig;
  agentId: string;
  model: string;
  userText: string;
  maxTokens: number;
  budgetMs: number;
}) => Promise<string | null>;

export type VoiceDeps = {
  askModel?: AskModel;
  cfg?: OpenClawConfig;
  /** Rollen-Autoritaet des anfragenden Turns; begrenzt das Stimm-Modell. */
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

/** Zieht `agents.defaults.voice` und die Agenten-Ebene zusammen. */
export function resolveVoiceSettings(
  cfg: OpenClawConfig | null | undefined,
  agentId?: string,
): ResolvedVoiceSettings | null {
  const defaults = cfg?.agents?.defaults?.voice;
  const entries = cfg?.agents?.entries;
  const entry =
    agentId && entries
      ? (entries[agentId]?.voice ?? entries[normalizeAgentId(agentId)]?.voice)
      : undefined;
  const merged: AgentVoiceConfig = { ...(defaults ?? {}), ...(entry ?? {}) };
  if ((merged.mode ?? "off") === "off") {
    return null;
  }
  const model = (merged.model ?? "").trim();
  if (!model) {
    return null;
  }
  return {
    model,
    budgetMs: merged.budgetMs ?? DEFAULT_BUDGET_MS,
    maxRewriteChars: merged.maxRewriteChars ?? DEFAULT_MAX_REWRITE_CHARS,
  };
}

/** Antworten, die nicht umformuliert werden duerfen. */
export function mustKeepVerbatim(
  text: string,
  maxRewriteChars = DEFAULT_MAX_REWRITE_CHARS,
): boolean {
  if (!text.trim()) return true;
  if (text.length > maxRewriteChars) return true;
  if (text.includes("```")) return true;
  if (/^\s*\|/m.test(text)) return true;
  if ((text.match(/https?:\/\//g) ?? []).length >= 3) return true;
  return false;
}

export function agentIdForVoice(sessionKey: string | undefined): string {
  try {
    return resolveAgentIdFromSessionKey(sessionKey);
  } catch {
    return DEFAULT_AGENT_ID;
  }
}

async function askModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  model: string;
  userText: string;
  maxTokens: number;
  budgetMs: number;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.budgetMs);
  try {
    const prepared = await acquireSimpleCompletionModelForAgent({
      cfg: params.cfg,
      agentId: params.agentId,
      modelRef: params.model,
      allowBundledStaticCatalogFallback: true,
      skipAgentDiscovery: true,
      signal: controller.signal,
    });
    if (!("model" in prepared)) {
      log.warn(`voice model unavailable: ${prepared.error}`);
      return null;
    }
    try {
      const attempt = async (reasoning: "off" | undefined, maxTokens: number): Promise<string> => {
        const apiKey = requireApiKey(prepared.auth, prepared.model.provider);
        const message = await completeWithPreparedSimpleCompletionModel({
          model: prepared.model,
          auth: { ...prepared.auth, apiKey },
          context: {
            systemPrompt: VOICE_SYSTEM,
            messages: [{ role: "user", content: params.userText, timestamp: Date.now() }],
          },
          cfg: params.cfg,
          agentId: params.agentId,
          options: {
            maxTokens,
            temperature: 0.35,
            // Ohne das verbraucht ein denkendes Modell das ganze Budget fuer
            // Zwischenschritte und liefert leeren Text (gesehen bei clowy-lora).
            ...(reasoning ? { reasoning } : {}),
            strictReasoningTags: true,
            signal: controller.signal,
          },
        });
        const text = sanitizeAssistantVisibleText(
          message.content
            .filter((block) => block.type === "text")
            .map((block) => (typeof block.text === "string" ? block.text.trim() : ""))
            .filter(Boolean)
            .join("\n"),
        ).trim();
        if (text.length === 0) {
          log.info(
            `voice attempt without text (reasoning=${reasoning ?? "model default"}, maxTokens=${maxTokens}, stopReason=${message.stopReason ?? "?"})`,
          );
        }
        return text;
      };

      // Manche Modelle liefern mit abgeschaltetem Reasoning leeren Text,
      // andere brauchen schlicht mehr Budget: zweiter Versuch mit Modelldefault.
      // Gemessen an ergo: eine 300-Zeichen-Vorlage braucht gut 300 Output-Token,
      // mit Nachdenken mehr. Ein zu kleines Budget endet in stopReason=length
      // ohne jeden Textblock.
      const baseTokens = Math.max(600, Math.ceil(params.userText.length * 1.5));
      const first = await attempt("off", baseTokens);
      if (first.length > 0) {
        return first;
      }
      const retry = await attempt(undefined, baseTokens * 2);
      if (retry.length === 0) {
        log.warn("voice pass returned no text after two attempts");
        return null;
      }
      return retry;
    } finally {
      await prepared[Symbol.asyncDispose]();
    }
  } catch (error) {
    log.warn(`voice pass failed: ${(error as Error)?.message ?? String(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Konfiguration fuer den Stimm-Pass. Der Gateway hat einen vorbereiteten
 * Snapshot; Prozesse ohne Snapshot (CLI, einmalige Laeufe) lesen die Datei.
 */
function currentConfig(): OpenClawConfig | null {
  try {
    const snapshot = getRuntimeConfig();
    if (snapshot) return snapshot;
  } catch {
    // "Runtime config is not prepared" - fall through to the config file.
  }
  try {
    return loadConfig({ skipPluginValidation: true });
  } catch (error) {
    log.warn(`voice config unavailable: ${(error as Error)?.message ?? String(error)}`);
    return null;
  }
}

/**
 * Formuliert eine fertige Antwort um. Gibt `null` zurueck, wenn die Antwort
 * unangetastet bleiben muss.
 */
export async function shapeReplyText(
  params: {
    text: string;
    cfg?: OpenClawConfig | null;
    agentId?: string;
    sessionKey?: string;
  },
  deps: VoiceDeps = {},
): Promise<string | null> {
  if (voicePassPaused()) return null;
  const cfg = params.cfg ?? deps.cfg ?? currentConfig();
  if (!cfg) return null;
  const agentId = params.agentId ?? agentIdForVoice(params.sessionKey);
  const settings = resolveVoiceSettings(cfg, agentId);
  if (!settings) return null;
  // Das Stimm-Modell darf nicht weiter reichen als die Rolle des Anfragenden:
  // sonst schickt der Pass die fertige Antwort an einen gesperrten Provider.
  if (deps.operatorAuthority) {
    try {
      assertOperatorModelAllowed(
        deps.operatorAuthority,
        parseModelRef(settings.model, DEFAULT_PROVIDER) ?? undefined,
      );
    } catch (error) {
      // SAFETY: catch-Parameter ist unknown; gelesen wird nur .message.
      const reason = (error as Error)?.message ?? String(error);
      log.warn(`voice model denied by operator policy: ${reason}`);
      return null;
    }
  }
  if (mustKeepVerbatim(params.text, settings.maxRewriteChars)) return null;

  const ask = deps.askModel ?? askModel;
  const started = Date.now();
  const shaped = await ask({
    cfg,
    agentId,
    model: settings.model,
    userText: params.text,
    maxTokens: Math.max(120, Math.ceil(params.text.length / 3)),
    budgetMs: settings.budgetMs,
  });
  if (!shaped) {
    pauseUntil = Date.now() + FAILURE_PAUSE_MS;
    log.info(
      `voice pass skipped (${Date.now() - started} ms); paused for ${Math.round(FAILURE_PAUSE_MS / 1000)}s`,
    );
    return null;
  }
  if (shaped === params.text) return null;
  log.info(
    `voice pass ${params.text.length} -> ${shaped.length} chars in ${Date.now() - started} ms`,
  );
  return shaped;
}

/**
 * Natives Gegenstueck zum frueheren Plugin-Hook: laeuft fuer jede ausgehende
 * Antwort vor den Plugin-Hooks und laesst sie unveraendert, wenn nichts greift.
 */
export async function applyVoicePass(
  params: {
    payload: ReplyPayload;
    kind: string;
    sessionKey?: string;
  },
  deps: VoiceDeps = {},
): Promise<ReplyPayload> {
  if (params.kind !== "final") return params.payload;
  const text = typeof params.payload.text === "string" ? params.payload.text : "";
  if (!text.trim()) return params.payload;
  // Fehlerantworten bleiben wortgleich: sie tragen Diagnose, die niemand umschreiben darf.
  const metadata = getReplyPayloadMetadata(params.payload);
  if (metadata?.runFailureReply || metadata?.terminalProviderError) return params.payload;

  let shaped: string | null = null;
  try {
    shaped = await shapeReplyText({ text, sessionKey: params.sessionKey }, deps);
  } catch (error) {
    log.warn(`voice pass aborted: ${(error as Error)?.message ?? String(error)}`);
    return params.payload;
  }
  if (!shaped) return params.payload;

  const next: ReplyPayload = { ...params.payload, text: shaped };
  copyReplyPayloadMetadata(params.payload, next);
  return next;
}
