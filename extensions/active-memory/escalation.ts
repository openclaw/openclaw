import { findCodeRegions } from "openclaw/plugin-sdk/text-chunking";
import type { ActiveMemoryMode } from "./types.js";

const RECALL_INTENT_PATTERNS = [
  /\b(?:previously|earlier|last time|used to)\b/iu,
  /\b(?:do|can|could|would)\s+you\s+(?:remember|recall)\b/iu,
  /\b(?:remember|recall)\s+(?:when|what|which|who|where|why|how)\b/iu,
  /\b(?:we|you|i)\s+(?:discussed|decided|agreed|said|talked about|chose)\b/iu,
  /\b(?:previous|earlier|past)\s+(?:decision|conversation|chat|discussion)\b/iu,
  /\b(?:yesterday|the other day|last (?:week|month|year)|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:days?|weeks?|months?|years?)\s+ago)\b/iu,
  /\b(?:what|which)(?:\s+(?!(?:we|you|i)\b)[\p{L}\p{N}'’_-]+){0,4}\s+did\s+(?:we|you|i)(?![\p{L}\p{N}_])/iu,
  /\bwhat (?:do|did) i usually\b/iu,
  /\b(?:what|which|when|where|why|how)\s+(?:did|have|had)\s+(?:we|you|i)\s+(?:decide|choose|discuss|agree|say|mention|talk|use|do)\b/iu,
  /\b(?:did|have|had)\s+(?:we|you|i)\s+(?:decide|choose|discuss|agree|say|mention|talk)\b/iu,
  /\b(?:conversation|chat|discussion)s?\s+(?:from|in|during)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{4})\b/iu,
  /\b(?:summarize|review|find|search)\s+(?:my|our|the)?\s*(?:past|previous|earlier)?\s*(?:conversation|chat|discussion)s?\b/iu,
  /(?:¿?qué\s+(?:decidimos|hablamos)|\b(?:recuerdas|recordar|anteriormente|ayer)\b|(?<![\p{L}\p{N}_])última vez(?![\p{L}\p{N}_]))/iu,
  /\bremind\s+(?:me|us)\s+(?:what|which|who|where|why|how)\b/iu,
];

// Recognize the user's question, not an outcome phrase embedded in an instruction.
// A matched question can have no named topic (e.g. 當時的結果是什麼？).
function chinesePastOutcomeTopic(text: string, questionMark: boolean): string | undefined {
  const question = text.replace(/^[請请][問问][，, ]*/u, "");
  const past =
    /^(?:[剛刚](?:[剛刚]|才)|稍早|先前|[之以]前|上[次回]|[當当那][時时]|那次|前面)(?:那[個个]|[講讲]的|的)?/u.exec(
      question,
    );
  const clause = past ? question.slice(past[0].length) : question;
  if (past) {
    const chosen = /^(?:我[們们]?|你[們们]?)?[決决]定用哪[個个]([\p{L}\p{N}]{1,12})$/u.exec(clause);
    if (chosen && questionMark) {
      return chosen[1];
    }
  }
  const later =
    /^(?:那[個个])?([\p{L}\p{N} ]{0,30}?)[後后][來来]怎[麼么]?[樣样]了?[呢嗎吗]?$/u.exec(clause);
  const outcome =
    later ??
    (past &&
      /^([\p{L}\p{N} ]{0,30}?)(?:(?:最[後后])?是?怎[麼么](?:[處处]理|解[決决]|[決决]定)的|(?:最[後后])?(?:[決决]定用|[選选]了)哪[個个]?|[結结]果是什[麼么])[呢嗎吗]?$/u.exec(
        clause,
      ));
  const topic = outcome?.[1]?.trim();
  if (
    topic === undefined ||
    /(?:本|[這这]一?)[次回]|[現现]在|今天|通常|平[時时]/u.test(topic) ||
    /^(?:[請请把將将幫帮]|翻[譯译]|解[釋释])/u.test(topic)
  ) {
    return undefined;
  }
  return topic;
}

const CHINESE_RECALL = {
  memoryQuestion: /[还還][记記]得|[记記]得(?=.{0,24}(?:[吗嗎]|[?？]))/u,
  pastReference:
    /(?:[之以]前|上(?:次|回)|曾[经經])[\s,，、:：]{0,3}(?:(?:我们|我們|我|你|您)?(?:(?:聊|[说說]|[谈談]|[讨討][论論]|提)(?:[过過](?=[了的这這那什吗嗎么麼?？。，、\s]|$)|[了的])|[决決]定(?:[过過](?=[了的这這那什吗嗎么麼?？。，、\s]|$)|了)|[记記][录錄](?:[过過](?=[了的这這那什吗嗎么麼?？。，、\s]|$)|了))|(?:的)?(?:聊天|[对對][话話])[记記][录錄]|的[资資]料)/u,
  future:
    /明(?:天|日|晚|年|早)|今(?:晚|夜|后|後)|[后後](?:天|日)|下(?:周|週|星期|(?:个|個)?月|次|回|礼拜|禮拜)|以(?:后|後)|之(?:后|後)|将来|將來|未来|未來|稍(?:后|後|晚)|待(?:会|會)|等(?:会|會|下)/u,
  retrospective:
    /(?:上(?:次|回|周|週|星期|(?:个|個)?月)|曾[经經]|昨(?:天|日))[\s,，、:：]{0,3}(?:我们|我們|我|你|您)?[\s,，、:：]{0,3}(?:聊|[说說]|[谈談]|[讨討][论論]|提|[决決]定|[记記][录錄])/u,
};

function chineseWords(text: string) {
  return new Intl.Segmenter("zh", { granularity: "word" }).segment(text);
}

function chineseComparisonTopic(clause: string): string | undefined {
  const predicate =
    /^(?:[請请]\s*)?(?:比[較较]|[對对][比照])|(?:(?:相比|比[較较]|[對对][比照])(?:一下)?|(?:有(?:什[麼么]|哪些|何)|哪[裡里])(?:不同|差[異异別别]|[區区][別别]))$/u.exec(
      clause,
    );
  if (!predicate) {
    return undefined;
  }
  const operands =
    predicate.index === 0 ? clause.slice(predicate[0].length) : clause.slice(0, predicate.index);
  const reference = CHINESE_RECALL.pastReference.exec(operands);
  if (!reference) {
    return undefined;
  }
  // 和 joins operands as a word, not inside a name such as 和平條約.
  const start = reference.index + reference[0].length;
  let end = operands.length;
  for (const word of chineseWords(operands)) {
    if (["跟", "和", "與", "与"].includes(word.segment)) {
      if (word.index >= start) {
        end = word.index;
      }
      break;
    }
  }
  const topic = operands.slice(start, end).replace(/^的/u, "").trim();
  return /^[\p{L}\p{N} ]{1,30}$/u.test(topic) ? topic : undefined;
}

// Match the boundary of the supplied original, not the wording of the next instruction.
function originalTextEnd(text: string): number {
  const opener = /^[\s\p{P}]*?(「」|`{3,}|~{3,})/u.exec(text);
  if (opener?.[1]) {
    if (opener[1] === "「」") {
      return opener[0].length;
    }
    const start = opener[0].length - opener[1].length;
    const [fence] = findCodeRegions(text.slice(start));
    if (fence?.block && fence.start === 0) {
      return start + fence.end;
    }
  }
  const end = /[（(]\s*(?:原文|正文|[內内]文)[結结]束\s*[)）]/u.exec(text);
  return end ? end.index + end[0].length : text.length;
}

const sentenceEnd = /[。.!！?？;；\n]/u;

// Read a predicate at the head of a step. An instrument is a word or a
// modifier + 的 + noun, not everything up to the next editing verb.
function* chineseActions(clause: string) {
  for (let action of clause.trim().split(/[並并]且?|然[後后]/u)) {
    action = action.replace(/^(?:[請请](?:你|您)?\s*)?(?:[幫帮]我\s*)?/u, "");
    if (!["先", "再", "用", "以"].includes(action.charAt(0))) {
      yield action;
      continue;
    }
    // ICU can group the leading step marker with the verb (先讀).
    const ordered = action.startsWith("先");
    if (ordered || action.startsWith("再")) {
      action = action.slice(1).trimStart();
    }
    const words = Array.from(chineseWords(action)).filter((word) => word.segment.trim());
    const later = ordered ? words.findIndex((word, i) => i > 0 && word.segment === "再") : -1;
    for (const start of later === -1 ? [0] : [0, later + 1]) {
      let head = start;
      if (words[start]?.segment === "用" || words[start]?.segment === "以") {
        head += words[start + 2]?.segment === "的" ? 4 : 2;
      }
      const end = start === 0 ? words[later]?.index : undefined;
      const word = words[head];
      if (word) {
        yield action.slice(word.index, end).trimEnd();
      }
    }
  }
}

// A signed count points to supplied sentences. Zero leaves named objects and
// their sources in the request; undefined means this isn't a text command.
function chineseTextOperand(
  action: string,
  punctuation: string,
  next: string | undefined,
): number | undefined {
  const command =
    /^(?:(?<transform>翻[譯译]|引用|引述|改[寫写]|朗[讀读]|[轉转]述|[複复]述)|解[釋释]|(?<compare>比[較较]|[對对][比照]))(?:一下)?\s*/u.exec(
      action,
    );
  if (!command?.groups) {
    return undefined;
  }
  const { transform, compare } = command.groups;
  const object = action.slice(command[0].length);
  if (object.includes("「」") || compare) {
    return 0;
  }
  const [prefix, following, previous, demonstrative, count = "一"] =
    /^(?:(以下|下[面列述])[這这那]?|([上前])|([這这那]))([一二兩两三四五六七八九十]|[1-9]\d*)?/u.exec(
      object,
    ) ?? [];
  const colon = punctuation.includes(":") || punctuation.includes("：");
  const introduced = following || (colon && (!transform || demonstrative));
  const source = !introduced && next && /^(?:[請请]\s*)?(?:[從从]|根[據据]|依[據据照])/u.test(next);
  if (prefix) {
    const words = chineseWords(object);
    const first = words.containing(0)?.segment ?? "";
    // Skip a demonstrative word (這個 | 句子), never a document name (前言 | 首 | 句).
    const start =
      demonstrative && !first.includes("句")
        ? Math.max(prefix.length, first.length)
        : prefix.length;
    const noun = /^整?(?:句子|句[話话]?)/u.exec(object.slice(start));
    const end = start + (noun?.[0].length ?? 0);
    if (noun && (end === object.length || words.containing(end)?.index === end)) {
      const n = "兩两".includes(count)
        ? 2
        : Number(count) || "一二三四五六七八九十".indexOf(count) + 1;
      const trailing = next === undefined || (!colon && sentenceEnd.test(punctuation));
      return previous || (!following && trailing) ? -n : source ? 0 : n;
    }
  }
  const takesText =
    following || (transform ? !object || colon : /(?:意思|含[義义])$/u.test(object));
  return takesText && !source ? 1 : 0;
}

// A text command can name its source (evidence) and introduce a sentence to
// work on (not evidence). Only the supplied sentence belongs to that command.
function chineseRecallRequest(message: string) {
  const maskedQuotes = message.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"/gu, "「」");
  const originalHeader = /(?:原文|正文|[內内]文)如下/gu;
  let unquoted = "";
  let cursor = 0;
  while (originalHeader.test(maskedQuotes)) {
    const start = originalHeader.lastIndex;
    unquoted += maskedQuotes.slice(cursor, start) + "「」";
    cursor = start + originalTextEnd(maskedQuotes.slice(start));
    originalHeader.lastIndex = cursor;
  }
  unquoted += maskedQuotes.slice(cursor);
  const clauses = Array.from(
    unquoted.matchAll(/([^，,:：。.!！?？;；\n]+)([，,:：。.!！?？;；\n]*)/gu),
    ([, words = "", end = ""]) => ({ words, end, supplied: false }),
  );
  let hasTextCommand = false;
  for (const [index, clause] of clauses.entries()) {
    if (clause.supplied) {
      continue;
    }
    const next = clauses[index + 1]?.words.trim();
    for (const action of chineseActions(clause.words)) {
      const span = chineseTextOperand(action, clause.end, next);
      if (span === undefined) {
        continue;
      }
      hasTextCommand = true;
      const step = Math.sign(span);
      let remaining = Math.abs(span);
      for (let i = index + step; remaining > 0; i += step) {
        const part = clauses[i];
        if (!part) {
          break;
        }
        part.supplied = true;
        const boundary = step > 0 ? part.end : (clauses[i - 1]?.end ?? "");
        if (sentenceEnd.test(boundary) || part.words.trim() === "「」") {
          remaining--;
        }
      }
    }
  }
  let evidence = "";
  let topic: string | undefined;
  for (const { words, end, supplied } of clauses) {
    if (!supplied) {
      const unquotedWords = words.replaceAll("「」", " ");
      evidence += unquotedWords + end;
      const text = unquotedWords.trim();
      topic ??= chinesePastOutcomeTopic(text, /[?？]/u.test(end)) ?? chineseComparisonTopic(text);
    }
  }
  return { evidence: evidence.replace(/\s+/gu, " "), topic, hasTextCommand };
}

// Future reminders stay quiet unless a completed past discussion or decision
// shows that its future topic is itself the subject of retrospective recall.
const LOCALIZED_RECALL_INTENT_PATTERNS = [
  {
    intent:
      /覚えて(?:る|ます|い(?:る|ます))(?!ように|状態に|ことに|ままに)|(?:前回|この前|この間|以前)(?!\s*より).{0,24}(?:話(?:した|していた(?!だ)|してた)|言った|伝えた|相談した|決めた)(?![いくが])/u,
    future:
      /明(?:日|晩)|今(?:晩|夜)|明後日|来(?:週|月|年)|次(?:回|の)|あとで|後で|後ほど|後日|あした|あす|今後|これから|将来/u,
    retrospective:
      /(?:前回|この前|この間|以前|先週|先月|昨日)(?!\s*より).{0,24}(?:話(?:した|していた(?!だ)|してた)|言った|伝えた|相談した|決めた)(?![いくが])/u,
  },
  {
    intent:
      /기억나(?:요|지(?:요)?|죠|ㅋ+)?(?![\p{L}\p{N}_])|(?:지난\s*번|저번|예전).{0,24}(?:논의했|(?:이야기|얘기|대화)했|말했|언급했|결정했)/u,
    future: /내(?:일|년)|오늘\s*(?:밤|저녁|오후)|모레|글피|차주|다음|나중|앞으로|미래|이따|곧/u,
    retrospective:
      /(?:지난\s*(?:번|주|달)|저번|예전|어제).{0,24}(?:논의했|(?:이야기|얘기|대화)했|말했|언급했|결정했)/u,
  },
  {
    intent:
      /(?<!\p{L})(?:помнишь|помните|вспоминаешь|вспоминаете|вспомни(?:те)?)(?!\p{L})|(?<!\p{L})напомни(?:те)?[,\s]+(?:(?:мне|нам)\s+)?(?:что|о\s+ч[её]м|как|когда|где|почему)(?!\p{L})|(?<!\p{L})(?:мы|ты|вы|я|в\s+прошлый\s+раз|раньше|вчера)(?!\p{L}).{0,32}(?<!\p{L})(?:обсуждал[аи]?|решил[аи]?|договорились|договорил(?:ся|ась)|говорил[аи]?|упоминали|упомянул[аи]?|выбрал[аи]?)(?!\p{L})/iu,
    future:
      /(?<!\p{L})(?:сегодня|завтра|послезавтра|вечером|потом|позже|будет|буду|будем|будешь|будете|будут)(?!\p{L})|в\s+(?:\d{1,2}(?::\d{2})?|понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)|на\s+следующей\s+неделе|в\s+следующем\s+месяце|в\s+будущем|через\s+(?:(?:\d+|один|одну|два|две|три|четыре|пять)\s+)?(?:минут|час|день|дня|дней|недел|месяц|год)/iu,
    retrospective:
      /(?<!\p{L})(?:вчера|позавчера|раньше|прежде|обсуждал[аи]?|решил[аи]?|договорились|договорил(?:ся|ась)|говорил[аи]?|упоминали|упомянул[аи]?|выбрал[аи]?)(?!\p{L})|в\s+прошлый\s+раз|на\s+прошлой\s+неделе|в\s+прошлом\s+месяце/iu,
  },
  {
    // -amos verbs are syncretic (present = past), so intent requires an
    // adjacent past marker or recall-question construction; "lembra" needs a
    // retrospective interrogative (o que/do que/quando/...) rather than a
    // bare question mark, so "lembra de configurar isso?" stays a reminder.
    intent:
      /(?<![\p{L}\p{N}_])(?:(?:lembra|recorda)(?:-se)?\s+(?:o\s+que|do\s+que|quando|onde|por\s+que|como|quem)\b|(?:ontem|anteontem|semana\s+passada|m[êe]s\s+passado|outro\s+dia|dia\s+desses|[úu]ltima\s+vez).{0,30}(?:discutimos|conversamos|decidimos|falamos|combinamos|investigamos)|(?:discutimos|conversamos|decidimos|falamos|combinamos|investigamos).{0,30}(?:ontem|anteontem|semana\s+passada|m[êe]s\s+passado|outro\s+dia|dia\s+desses|[úu]ltima\s+vez|hoje)|a\s+gente\s+(?:discutiu|decidiu|conversou|falou|combinou)|o\s+que\s+(?:decidimos|discutimos|conversamos|falamos|combinamos))(?![\p{L}\p{N}_])/iu,
    future:
      /(?<![\p{L}\p{N}_])(?:amanh[ãa]|depois\s+de\s+amanh[ãa]|pr[óo]xima\s+semana|pr[óo]ximo\s+(?:m[êe]s|ano)|(?:semana|m[êe]s|ano)\s+que\s+vem|daqui\s+a|no\s+futuro|em\s+breve|mais\s+tarde|hoje\s+[àa]\s+(?:noite|tarde))(?![\p{L}\p{N}_])/iu,
    retrospective:
      /(?<![\p{L}\p{N}_])(?:(?:ontem|anteontem|semana\s+passada|m[êe]s\s+passado|outro\s+dia|dia\s+desses|[úu]ltima\s+vez).{0,30}(?:discutimos|conversamos|decidimos|falamos|combinamos|investigamos|discutiu|decidiu|conversou|falou|combinou)|(?:discutimos|conversamos|decidimos|falamos|combinamos|investigamos).{0,30}(?:ontem|semana\s+passada|m[êe]s\s+passado|outro\s+dia|[úu]ltima\s+vez)|(?:lembra|recorda)(?:-se)?\s+(?:o\s+que|do\s+que|quando|onde|por\s+que|como|quem)\b.{0,30}(?:decidimos|discutimos|conversamos|falamos|combinamos|investigamos))(?![\p{L}\p{N}_])/iu,
  },
  {
    // French: recall questions (tu te souviens / rappelle-moi ce que…) or
    // completed-discussion context (on en a parlé, je t'ai dit, hier … décidé).
    // Plain passé composé ("on a décidé d'aller au cinéma") stays quiet: "on"
    // usually narrates the user's own life. "Tu te souviens de/d' + X" is left
    // to the recall model: object spelling can't tell a name ("Roger") from a
    // remember-to verb, and future cues already suppress reminders.
    // Unaccented spellings and curly apostrophes (iOS autocorrect) are accepted.
    intent:
      /(?<![\p{L}\p{N}_])(?:(?:(?:tu\s+te|vous\s+vous)\s+(?:souviens|souvenez|rappelles?|rappelez)|(?:te|vous)\s+(?:souviens|souvenez|rappelles?|rappelez)-(?:tu|vous)|tu\s+t['’]en\s+(?:souviens|rappelles?)|rappelle(?:z)?-(?:moi|nous)\s+(?:ce\s+qu|de\s+quoi|quand|o[ùu]|comment|pourquoi|quel(?:le)?s?|qui))|(?:qu['’]est-ce\s+qu['’](?:on|nous)\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|(?:on|nous)\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])(?:\s+de)?\s+quoi|de\s+quoi\s+(?:on\s+(?:a|avait)|avons-nous|avions-nous)\s+(?:d[ée]j[àa]\s+)?(?:parl[ée]|discut[ée])|qu['’](?:avons|avions)-nous\s+(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_]))|(?:(?:on|nous)\s+en\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?:parl[ée]|discut[ée])|(?:on\s+a|nous\s+avons)\s+d[ée]j[àa]\s+(?:parl[ée]|discut[ée])|comme\s+(?:on|nous)\s+(?:l['’]|en\s+)?(?:avait|avions)\s+(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|je\s+(?:te\s+l['’]|t['’])(?:ai|avais)\s+(?:d[ée]j[àa]\s+)?(?:dit|parl[ée]|racont[ée]|mentionn[ée]|expliqu[ée])|tu\s+(?:me\s+l['’]|m['’])(?:as|avais)\s+(?:d[ée]j[àa]\s+)?(?:dit|conseill[ée]|sugg[ée]r[ée]|recommand[ée]|propos[ée]|expliqu[ée]|racont[ée])|la\s+derni[èe]re\s+fois\s+(?:qu['’]on|que\s+nous|que\s+tu\s+m['’]|que\s+je\s+t['’]))|(?:(?<![\p{L}\p{N}_])(?:hier|avant-hier|la\s+derni[èe]re\s+fois|l['’]autre\s+(?:jour|fois|soir)|la\s+semaine\s+derni[èe]re|le\s+mois\s+dernier|il\s+y\s+a\s+(?:\d+|une?|deux|trois|quelques|plusieurs)\s+(?:jours?|semaines?|mois|ans|ann[ée]es?))(?![\p{L}\p{N}_]).{0,30}(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_]).{0,30}(?<![\p{L}\p{N}_])(?:hier|avant-hier|la\s+derni[èe]re\s+fois|l['’]autre\s+(?:jour|fois|soir)|la\s+semaine\s+derni[èe]re|le\s+mois\s+dernier|il\s+y\s+a\s+(?:\d+|une?|deux|trois|quelques|plusieurs)\s+(?:jours?|semaines?|mois|ans|ann[ée]es?))(?![\p{L}\p{N}_])))(?![\p{L}\p{N}_])/iu,
    future:
      /(?<![\p{L}\p{N}_])(?:(?:demain|apr[èe]s-demain|ce\s+soir|plus\s+tard|bient[ôo]t|la\s+semaine\s+prochaine|le\s+mois\s+prochain|l['’]an(?:n[ée]e)?\s+prochaine?|dans\s+(?:\d+|une?|deux|trois|quelques)\s+(?:minutes?|heures?|jours?|semaines?|mois|ans)|[àa]\s+l['’]avenir))(?![\p{L}\p{N}_])/iu,
    retrospective:
      /(?<![\p{L}\p{N}_])(?:(?:qu['’]est-ce\s+qu['’](?:on|nous)\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|(?:on|nous)\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])(?:\s+de)?\s+quoi|de\s+quoi\s+(?:on\s+(?:a|avait)|avons-nous|avions-nous)\s+(?:d[ée]j[àa]\s+)?(?:parl[ée]|discut[ée])|qu['’](?:avons|avions)-nous\s+(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_]))|(?:(?:on|nous)\s+en\s+(?:a|avait|avons|avions)\s+(?:d[ée]j[àa]\s+)?(?:parl[ée]|discut[ée])|(?:on\s+a|nous\s+avons)\s+d[ée]j[àa]\s+(?:parl[ée]|discut[ée])|comme\s+(?:on|nous)\s+(?:l['’]|en\s+)?(?:avait|avions)\s+(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|je\s+(?:te\s+l['’]|t['’])(?:ai|avais)\s+(?:d[ée]j[àa]\s+)?(?:dit|parl[ée]|racont[ée]|mentionn[ée]|expliqu[ée])|tu\s+(?:me\s+l['’]|m['’])(?:as|avais)\s+(?:d[ée]j[àa]\s+)?(?:dit|conseill[ée]|sugg[ée]r[ée]|recommand[ée]|propos[ée]|expliqu[ée]|racont[ée])|la\s+derni[èe]re\s+fois\s+(?:qu['’]on|que\s+nous|que\s+tu\s+m['’]|que\s+je\s+t['’]))|(?:(?<![\p{L}\p{N}_])(?:hier|avant-hier|la\s+derni[èe]re\s+fois|l['’]autre\s+(?:jour|fois|soir)|la\s+semaine\s+derni[èe]re|le\s+mois\s+dernier|il\s+y\s+a\s+(?:\d+|une?|deux|trois|quelques|plusieurs)\s+(?:jours?|semaines?|mois|ans|ann[ée]es?))(?![\p{L}\p{N}_]).{0,30}(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_]).{0,30}(?<![\p{L}\p{N}_])(?:hier|avant-hier|la\s+derni[èe]re\s+fois|l['’]autre\s+(?:jour|fois|soir)|la\s+semaine\s+derni[èe]re|le\s+mois\s+dernier|il\s+y\s+a\s+(?:\d+|une?|deux|trois|quelques|plusieurs)\s+(?:jours?|semaines?|mois|ans|ann[ée]es?))(?![\p{L}\p{N}_]))|(?:(?:tu\s+te|vous\s+vous)\s+(?:souviens|souvenez|rappelles?|rappelez)|(?:te|vous)\s+(?:souviens|souvenez|rappelles?|rappelez)-(?:tu|vous)|tu\s+t['’]en\s+(?:souviens|rappelles?)|rappelle(?:z)?-(?:moi|nous)\s+(?:ce\s+qu|de\s+quoi|quand|o[ùu]|comment|pourquoi|quel(?:le)?s?|qui)).{0,40}(?:on\s+a|nous\s+avons|on\s+avait|nous\s+avions|j['’]ai|tu\s+as|je\s+t['’]ai|tu\s+m['’]as)\s+(?:d[ée]j[àa]\s+)?(?<![\p{L}\p{N}_])(?:parl[ée]|discut[ée]|d[ée]cid[ée]|dit|convenu|choisi)(?![\p{L}\p{N}_]))(?![\p{L}\p{N}_])/iu,
  },
  {
    // German recall questions; completed discussions can refer to future plans.
    intent:
      /(?<![\p{L}\p{N}_])(?:wei(?:ß|ss)t\s+du\s+(?:(?:das|es)\s+)?noch(?!\s+(?:mehr|etwas|anderes|weiteres)\b)|erinnerst\s+du\s+dich|erinnern\s+Sie\s+sich|(?:kannst\s+du\s+dich|k(?:ö|oe)nnen\s+Sie\s+sich)\s+(?:noch\s+)?(?:daran\s+)?erinnern|wie\s+(?:war|hie(?:ß|ss))\s+(?:(?:das|der|die|es)\s+[^.!?]{0,40}?)?noch\s*(?:ein)?mal|(?:was|wann|wo|wie|wer|welche[nmrs]?|wor(?:ü|ue)ber|wovon|woran|warum)\s+(?:hab(?:e|en|t)?|(?:hat|woll|soll)te(?:n|st|t)?|hast)\s+(?:wir|ich|du|ihr|Sie)\b.{0,60}?(?<![\p{L}\p{N}_])(?:besprochen|gesprochen|geredet|entschieden|beschlossen|ausgemacht|vereinbart|geplant|gesagt|erz(?:ä|ae)hlt|erw(?:ä|ae)hnt|diskutiert|(?:vor)?gestern|vorhin|neulich|damals|zuletzt|letzte[nrs]?\s+(?:Woche|Wochenende|Monat|Jahr|Mal)))(?![\p{L}\p{N}_])/iu,
    future:
      /(?<![\p{L}\p{N}_])(?:(?<!heute\s|gestern\s|vorgestern\s)morgen|(?:ü|ue)bermorgen|n(?:ä|ae)chste[nrs]?\s+(?:Woche|Wochenende|Monat|Jahr|Mal)|sp(?:ä|ae)ter|nachher|demn(?:ä|ae)chst|bald|in\s+Zukunft|heute\s+(?:Abend|Nacht|Nachmittag)|in\s+(?:\d+|ein(?:e[rm]?)?|zwei|drei|vier|f(?:ü|ue)nf|sechs|sieben|acht|neun|zehn|ein\s+paar|einigen|mehreren)\s+(?:Minuten?|Stunden?|Tag(?:e|en)?|Wochen?|Monat(?:e|en)?|Jahr(?:e|en)?))(?![\p{L}\p{N}_])/iu,
    retrospective:
      /(?<![\p{L}\p{N}_])(?:(?:haben|hatten|hab|habe|hast|habt|hatte|hattest|hattet)\s+(?:wir|ich|du|ihr|Sie)\b.{0,60}?(?<![\p{L}\p{N}_])(?:besprochen|gesprochen|geredet|entschieden|beschlossen|ausgemacht|vereinbart|geplant|gesagt|erz(?:ä|ae)hlt|erw(?:ä|ae)hnt|diskutiert)|(?:wir|ich|du|ihr|Sie)\b.{0,60}?(?<![\p{L}\p{N}_])(?:besprochen|gesprochen|geredet|entschieden|beschlossen|ausgemacht|vereinbart|geplant|gesagt|erz(?:ä|ae)hlt|erw(?:ä|ae)hnt|diskutiert)\s+(?:haben|hatten|hab|habe|hast|habt|hatte|hattest|hattet))(?![\p{L}\p{N}_])/iu,
  },
];

type RecallDecision =
  | { decision: "recall"; searchTopic?: string }
  | { decision: "mode-off" | "strong-lane-one-hit" | "no-recall-intent" };

export function resolveRecallEscalationDecision(params: {
  mode: ActiveMemoryMode;
  message: string;
  hasStrongLaneOneHit: boolean;
}): RecallDecision {
  if (params.mode === "off") {
    return { decision: "mode-off" };
  }
  if (params.mode === "escalate" && params.hasStrongLaneOneHit) {
    return { decision: "strong-lane-one-hit" };
  }
  const normalized = params.message.replace(/\s+/g, " ").trim();
  const chinese = /\p{Script=Han}/u.test(normalized)
    ? chineseRecallRequest(params.message)
    : undefined;
  const otherLanguageEvidence = chinese?.hasTextCommand ? chinese.evidence : normalized;
  if (RECALL_INTENT_PATTERNS.some((pattern) => pattern.test(otherLanguageEvidence))) {
    return { decision: "recall" };
  }
  if (
    chinese &&
    (chinese.topic !== undefined ||
      CHINESE_RECALL.memoryQuestion.test(chinese.evidence) ||
      CHINESE_RECALL.pastReference.test(chinese.evidence)) &&
    (!CHINESE_RECALL.future.test(normalized) || CHINESE_RECALL.retrospective.test(chinese.evidence))
  ) {
    return {
      decision: "recall",
      searchTopic: chinese.topic || undefined,
    };
  }
  if (
    LOCALIZED_RECALL_INTENT_PATTERNS.some(
      ({ intent, future, retrospective }) =>
        intent.test(otherLanguageEvidence) &&
        (!future.test(normalized) || retrospective.test(otherLanguageEvidence)),
    )
  ) {
    return { decision: "recall" };
  }
  return params.mode === "always" ? { decision: "recall" } : { decision: "no-recall-intent" };
}
