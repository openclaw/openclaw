import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  hasRecallIntent,
  resolveRecallEscalationDecision,
  resolveRecallEscalationDecisionWithDecider,
} from "./escalation.js";

describe("active-memory escalation", () => {
  const decide = (
    mode: Parameters<typeof resolveRecallEscalationDecision>[0]["mode"],
    message: string,
    hasStrongLaneOneHit = false,
  ) => resolveRecallEscalationDecision({ mode, message, hasStrongLaneOneHit });

  it.each([
    "Do you remember what we decided to deploy tomorrow?",
    "What did we discuss last time?",
    "What did I say about the deployment plan?",
    "What phrase did we use for the deployment plan?",
    "Which internal shortcut name did you use?",
    "Which short internal project label did you use?",
    "What label did I use for the rollout?",
    "Which user's label did we use?",
    "What user’s label did I use?",
    "Which database did we choose?",
    "Summarize the conversations from January",
    "¿Qué decidimos para mañana?",
    "¿Cuál fue la última vez que hablamos?",
    "Can you remind me what seat I prefer?",
    "What happened two weeks ago?",
    "你记得数据库配置吗？",
    "你還記得我們上週決定明天部署的方案嗎？",
    "幫我找一下之前的聊天記錄",
    "之前  讨论过的那个方案",
    "我们之前决定过的部署方案是什么？",
    "この設定を覚えてますか？",
    "以前話していた設定は何ですか？",
    "先週相談した明日の予定を覚えてる？",
    "지난 번에 우리가 이야기했던 설정은 뭐였어?",
    "그 설정 기억나ㅋㅋ",
    "지난 주에 논의했던 다음 배포 일정 기억나죠?",
    "Что мы обсуждали на прошлой неделе?",
    "Напомни, о чём мы договорились в прошлый раз",
    "Помнишь, что мы решили развернуть завтра?",
    "Вспомни, что мы решили вчера",
    "Помнишь, что мы решили вчера? Напомни мне завтра, что нужно отправить отчёт",
    "Помнишь, как отправить отчёт?",
    "Qual foi a causa raiz do problema que investigamos hoje?",
    "Sem olhar a conversa atual: o que decidimos sobre o upgrade?",
    "O que a gente discutiu ontem sobre memória?",
    "Você lembra o que combinamos na semana passada?",
    "Lembra-se do que conversamos outro dia?",
    "Você lembra o que decidimos para amanhã?",
    "Voce lembra o que combinamos no mes passado?",
    "Você recorda o que combinamos na semana passada?",
    "Procura na nossa conversa onde falámos do USER.md",
    "Pesquisa nas nossas conversas o que ficou decidido",
    "Revê a nossa conversa sobre o projeto",
    "O que combinámos sobre o projeto?",
    "O que combinámos para amanhã?",
    "O que falámos para amanhã?",
    "Ontem conversámos sobre o projeto",
    "O que combinamos sobre o projeto?",
    "Lembras-te do que decidimos ontem?",
    "Tu te rappelles ce que je t'ai dit sur mon genou ?",
    "Te souviens-tu du restaurant dont on a parlé ?",
    "Tu t’en souviens ?",
    "Rappelle-moi ce qu'on avait décidé pour le PC",
    "Qu'est-ce qu'on a décidé pour le budget ?",
    "On a décidé quoi pour le modèle ?",
    "De quoi avons-nous parlé la semaine dernière ?",
    "Qu'avons-nous décidé ?",
    "On en a déjà parlé, non ?",
    "Je t'ai déjà dit que je préfère les chats",
    "Comme je te l'avais dit, le budget est serré",
    "Tu m'as conseillé un livre, c'était lequel ?",
    "La dernière fois qu'on a parlé de Kyoto, tu m'as suggéré un parc",
    "L'autre jour on a discuté du serveur",
    "Il y a deux semaines on a choisi un hébergeur",
    "Tu te souviens de ce qu'on a décidé pour demain ?",
    "Hier je t'ai dit que je partais demain",
    "tu te souviens de ce quon a decide la semaine derniere ?",
    "Qu’est-ce qu’on a dit pour Kyoto ?",
    "Tu te souviens de Roger ?",
    "Vous vous rappelez de Gauthier ?",
    "Tu te souviens d'envoyer le rapport ?",
    "Erinnerst du dich an das Rezept?",
    "Was habe ich dir gesagt?",
    "Weißt du noch, was wir letzte Woche besprochen haben?",
    "Weisst du noch, was wir für morgen entschieden haben?",
    "Kannst du dich noch daran erinnern, was wir beschlossen haben?",
    "Wie hieß noch mal der Handwerker?",
    "Wie hiess das nochmal?",
    "Was hatten wir für nächste Woche ausgemacht?",
    "Worüber haben wir für übermorgen gesprochen?",
    "Was wollten wir letzte Woche kaufen?",
    "Weißt du noch, was gestern Morgen passiert ist?",
    "Weißt du noch, was vorgestern Morgen passiert ist?",
    "Was hattest du mir gestern gesagt?",
    "Hatten wir nicht schon mal entschieden, das Plugin zu sperren?",
    "Hatten wir nicht schon mal besprochen, welche Speicherpfade wir sperren?",
    "Haben wir das nicht gestern beschlossen?",
    "Habt ihr das nicht gestern entschieden?",
    "Hab ich das nicht gesagt?",
    "Hattet ihr das nicht schon vereinbart?",
    "Hatten Sie das nicht damals gesagt?",
    "che motto usavo?",
    "cosa avevamo deciso sul motto, nei mesi scorsi?",
    "Ti ricordi cosa abbiamo deciso per il server?",
    "Ieri abbiamo parlato del deploy, giusto?",
    "Ti ricordi di Cesare?",
    "Ti ricordi Preston?",
  ])("recognizes recall intent in %j", (message) => {
    expect(decide("escalate", message)).toBe("recall");
  });

  it.each([
    "What phrase should we use for the deployment plan?",
    "What phrase do we use for the deployment plan?",
    "What phrase will we use for the deployment plan?",
    "What phrase did they use for the deployment plan?",
    "What label did Iñaki use?",
    "Which label did you2 use?",
    "What label did we_name use?",
    "Choose what label to display; did we enable it?",
    "What extra long internal project label did we use?",
    "The deployment plan uses the label we picked.",
    "What we did we did for a reason.",
    "What I did we can review in the report.",
    "Remember to send the report",
    "How does prior authorization work?",
    "部署之前先整理聊天记录",
    "你還記得明天發送報告嗎？",
    "你记得上周的报告明天发送吗？",
    "医生说过敏反应很严重",
    "讨论过期证书怎么更新",
    "上次天气不错",
    "この設定を覚えておいて",
    "以前より話しやすくなった",
    "以前のように話したくない",
    "以前会話したい",
    "以前話していただけますか",
    "この設定を覚えているように設定して",
    "この設定を覚えている状態にして",
    "覚えていることにして",
    "覚えてるままにして",
    "今晩覚えてますか？",
    "지난번 설정을 내일 기억나요?",
    "지난번 날씨가 좋았어",
    "Напомни мне завтра о вчерашней встрече",
    "Ты помнишь, что нужно сегодня отправить отчёт?",
    "Ты помнишь через неделю отправить отчёт?",
    "Ты помнишь, что нужно будет отправить отчёт?",
    "Amanhã vamos decidir o upgrade",
    "Tenta resolver pff",
    "Olá",
    "Amanhã procura na nossa conversa o plano do projeto",
    "O que combinamos amanhã?",
    "O que vamos combinar sobre o projeto?",
    "Combinámos ir ao cinema amanhã.",
    "Procura na documentação como configurar o USER.md",
    "Lembra de enviar o relatório amanhã?",
    "Lembra de configurar isso?",
    "Falamos inglês.",
    "Você lembra o que fazer semana que vem?",
    "A lembrança de ontem é boa.",
    "Lembra o que fazer amanha?",
    "Esse arquivo relembra como configurar o serviço.",
    "Rappelle-moi de sortir les poubelles demain",
    "Tu te souviens d'envoyer le rapport demain ?",
    "On a décidé d'aller au cinéma ce soir.",
    "J'ai parlé à mon patron aujourd'hui.",
    "Rappelle-moi dans une heure de rappeler Ting",
    "Hier on a fait un audit.",
    "J'ai dit que mon cahier était plein.",
    "Erinnere mich morgen an den Termin",
    "Erinnere mich daran, was wir gestern besprochen haben",
    "Merk dir, dass ich Kaffee mag",
    "Gestern habe ich Pizza gegessen",
    "Weißt du noch mehr darüber?",
    "Erinnerst du dich morgen an den Termin?",
    "Erinnerst du dich in fünf Minuten an den Kuchen?",
    "Weißt du noch, ob wir übermorgen Zeit haben?",
    "Weißt du noch, was nächste Woche ansteht?",
    "Was wollten wir morgen kaufen?",
    "Schreib als letztes Wort ENDE",
    "Ricordami di comprare il latte domani",
    "Ti ricordi domani di mandare il rapporto?",
    "Ti ricordi tra due mesi di chiamare Marco?",
    "Ti ricordiamo di inviare il rapporto.",
    "Il computer che usavo era lento.",
    "Ieri ho detto a mia madre che parto",
    "Che cosa devo comprare?",
    "Erinnerst du dich morgen daran, was mit dem Kunden besprochen werden soll?",
    "Habe ich gesagt, dass wir das Plugin sperren",
    "Haben wir das nicht gestern beschlossen.",
    "Hast du morgen Zeit für das Gespräch?",
    "Hatten wir vor, das Plugin zu sperren?",
    "Haben wir morgen eine Besprechung?",
    "Erinnere mich morgen an das Gespräch von gestern",
    "Erinnere mich morgen an das Gespräch von gestern?",
    "Haben sie das entschieden?",
    "Hatten sie das gesagt?",
    "Hast du morgen Zeit, damit das besprochen werden kann?",
    "Haben Sie morgen Zeit, damit das besprochen werden kann?",
    "Haben wir morgen ein Meeting, in dem das entschieden wird?",
    "Wie lange haben wir noch, bis das entschieden ist?",
    "Haben wir einen Plan, wie das gesagt werden soll?",
    "Haben Sie morgen ein Meeting, in dem das entschieden wird?",
    "Haben wir morgen ein Meeting oder wird das erst später entschieden?",
    "Haben Sie morgen ein Meeting oder wird das erst später entschieden?",
    "Haben wir Zeit oder wird das entschieden?",
    "Haben Sie Zeit oder wird das entschieden?",
    "Habe ich Zeit oder werde ich erwähnt?",
    "Hast du Zeit oder wirst du erwähnt?",
    "Habt ihr Zeit oder werdet ihr erwähnt?",
    "Haben wir Zeit oder werden wir erwähnt?",
    "Haben Sie das bis morgen entschieden?",
    "Habt ihr morgen alles von gestern besprochen?",
    "Haben wir ein Meeting oder ist das noch nicht entschieden?",
    "Hast du Zeit damit das besprochen ist?",
    "Hab ich gestern gesagt, sorry. Hast du das bis morgen entschieden?",
    "Haben wir ein Meeting oder wird das noch entschieden?",
    "Hast du Zeit damit das besprochen werden kann?",
  ])("does not mistake ordinary or future-facing %j for recall intent", (message) => {
    expect(hasRecallIntent(message)).toBe(false);
  });

  it("requires recall intent and a weak deterministic lane in escalate mode", () => {
    const message = "What did we decide last time?";
    expect(decide("escalate", message)).toBe("recall");
    expect(decide("escalate", message, true)).toBe("strong-lane-one-hit");
    expect(decide("escalate", "Explain the current configuration")).toBe("no-recall-intent");
  });

  it("preserves always mode and disables escalation in off mode", () => {
    expect(decide("always", "No recall phrasing here", true)).toBe("recall");
    expect(decide("off", "Do you remember this?")).toBe("mode-off");
  });

  it.each([
    ["recall", "Explain the current configuration", "recall"],
    ["skip", "What did we decide last time?", "decision-skip"],
    ["abstain", "What did we decide last time?", "recall"],
    ["abstain", "Explain the current configuration", "no-recall-intent"],
  ] as const)(
    "lets a decider result of %s resolve %j as %s",
    async (deciderResult, message, expected) => {
      const signal = new AbortController().signal;
      await expect(
        resolveRecallEscalationDecisionWithDecider({
          mode: "escalate",
          message,
          searchQuery: `recent context\n${message}`,
          hasStrongLaneOneHit: false,
          decider: {
            decide: async (params) => {
              expect(params.searchQuery).toBe(`recent context\n${message}`);
              return deciderResult;
            },
          },
          signal,
        }),
      ).resolves.toBe(expected);
    },
  );

  it.each([
    ["off", false, "mode-off"],
    ["always", false, "recall"],
    ["escalate", true, "strong-lane-one-hit"],
  ] as const)(
    "does not call the decider in mode=%s with strongLaneOne=%s",
    async (mode, hasStrongLaneOneHit, expected) => {
      let calls = 0;
      await expect(
        resolveRecallEscalationDecisionWithDecider({
          mode,
          message: "What did we decide last time?",
          searchQuery: "What did we decide last time?",
          hasStrongLaneOneHit,
          decider: {
            decide: async () => {
              calls += 1;
              return "skip" as const;
            },
          },
          signal: new AbortController().signal,
        }),
      ).resolves.toBe(expected);
      expect(calls).toBe(0);
    },
  );

  it.each([
    ["invalid", async () => "invalid" as never, "invalid-result"],
    [
      "times out",
      async ({ signal }: { signal: AbortSignal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return "skip" as const;
      },
      "timeout",
    ],
    ["ignores abort", async () => await new Promise<"skip">(() => {}), "timeout"],
  ] as const)(
    "falls back to the built-in matcher when the decider %s",
    async (_label, decideRecall, expectedReason) => {
      // Drive the decider deadline with a fake clock instead of waiting on real timers.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const fallbacks: string[] = [];
      const pending = resolveRecallEscalationDecisionWithDecider({
        mode: "escalate",
        message: "What did we decide last time?",
        searchQuery: "What did we decide last time?",
        hasStrongLaneOneHit: false,
        decider: { decide: decideRecall },
        signal: new AbortController().signal,
        timeoutMs: 5,
        onDeciderFallback: (reason) => fallbacks.push(reason),
      });
      await vi.advanceTimersByTimeAsync(5);
      await expect(pending).resolves.toBe("recall");
      expect(fallbacks).toEqual([expectedReason]);
    },
  );
});
