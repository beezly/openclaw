import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  readSpeakableRealtimeVoiceToolResult,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimezone } from "openclaw/plugin-sdk/time-runtime";
import type { BedrockNovaSonicConfig } from "./nova-sonic-config.js";

const CONSULT = REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME;
const CONTROL = REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME;

const CORE_TALK_INSTRUCTIONS = [
  "You are OpenClaw's realtime voice interface. Keep spoken replies concise.",
  `If the user asks for code, repository state, files, current OpenClaw context, tool-backed actions, or deeper reasoning, call ${CONSULT} and then summarize the result naturally.`,
  `Do not claim you cannot use tools, perform actions, or reach OpenClaw unless ${CONSULT} returns that failure.`,
  `When ${CONSULT} is in progress, speak one brief acknowledgement such as "Let me check that for you", then wait for the final OpenClaw result before answering with the actual result.`,
  `If OpenClaw is already working through ${CONSULT} and the user asks in any language for progress, cancellation, a redirect/change, or a follow-up, call ${CONTROL} with the semantic mode.`,
  "For greetings and casual chatter while OpenClaw is working, answer naturally and do not redirect the active work.",
].join(" ");
const CORE_TALK_EXTRA_HEADER = "\n\nAdditional realtime instructions:\n";
const CORE_TALK_HISTORY_MARKER =
  "\n\nQuoted shared-session history from before this voice connection.";

const FEMININE_VOICES = new Set(["kiara", "carolina", "ambre", "beatrice", "lupe", "tiffany"]);
const MASCULINE_VOICES = new Set(["arjun", "leo", "florian", "lorenzo", "carlos", "matthew"]);

const DAYS_AFTER_TOMORROW = 5;

export const NOVA_SONIC_ACKNOWLEDGE_TEXT =
  "Tell the user in one short, natural sentence that you're working on their request, then wait for the result.";

const CONSULT_TOOL_DESCRIPTION =
  "Ask OpenClaw, the user's own agent, to answer or carry out the user's request with its tools, files, memory and the web. The result holds the words to speak.";
const CONTROL_TOOL_DESCRIPTION =
  "Check on, stop, change or add to the OpenClaw request that is already running, when the user asks about it.";

type NovaSonicShapedResult = { status: string; speak?: string; next: string };

export function resolveNovaSonicTimeZone(cfg: OpenClawConfig | undefined): string {
  const configured = cfg?.agents?.defaults?.userTimezone?.trim();
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (configured && resolveTimezone(configured)) || (host && resolveTimezone(host)) || "UTC";
}

function formatLongDate(date: Date, timeZone: string, withYear: boolean): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    ...(withYear ? { year: "numeric" } : {}),
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return [part("weekday"), part("day"), part("month"), withYear ? part("year") : ""]
    .filter(Boolean)
    .join(" ");
}

function readLocalCalendarDay(date: Date, timeZone: string): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return { y: read("year"), m: read("month"), d: read("day") };
}

export function buildNovaSonicTimeSection(now: Date, timeZone: string): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  const zoneName =
    new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "long" })
      .formatToParts(now)
      .find((entry) => entry.type === "timeZoneName")?.value ?? timeZone;
  const { y, m, d } = readLocalCalendarDay(now, timeZone);
  const dayAt = (offset: number) => new Date(Date.UTC(y, m - 1, d + offset, 12));
  const upcoming = Array.from({ length: DAYS_AFTER_TOMORROW }, (_, index) =>
    formatLongDate(dayAt(index + 2), "UTC", false),
  );
  return [
    "[CURRENT TIME]",
    `- When this session started it was ${time}, ${zoneName}, on ${formatLongDate(now, timeZone, true)}.`,
    `- Today is ${formatLongDate(dayAt(0), "UTC", true)}. Yesterday was ${formatLongDate(dayAt(-1), "UTC", false)}. Tomorrow is ${formatLongDate(dayAt(1), "UTC", false)}.`,
    `- The days after that are ${upcoming.slice(0, -1).join(", ")} and ${upcoming.at(-1)}.`,
    "- Answer questions about the date, weekday or time from these lines, and give the time as approximate.",
  ].join("\n");
}

function splitCoreTalkInstructions(instructions: string): { operator: string; history: string } {
  if (!instructions.startsWith(CORE_TALK_INSTRUCTIONS)) {
    return { operator: instructions.trim(), history: "" };
  }
  let rest = instructions.slice(CORE_TALK_INSTRUCTIONS.length);
  let history = "";
  const historyIndex = rest.lastIndexOf(CORE_TALK_HISTORY_MARKER);
  if (historyIndex >= 0) {
    history = rest.slice(historyIndex).trim();
    rest = rest.slice(0, historyIndex);
  }
  if (rest.startsWith(CORE_TALK_EXTRA_HEADER)) {
    rest = rest.slice(CORE_TALK_EXTRA_HEADER.length);
  }
  return { operator: rest.trim(), history };
}

function buildRoleSection(voice: BedrockNovaSonicConfig["voice"]): string {
  const gender = FEMININE_VOICES.has(voice)
    ? " female"
    : MASCULINE_VOICES.has(voice)
      ? " male"
      : "";
  return [
    "[ROLE]",
    `- You are OpenClaw's voice assistant, a warm, professional and helpful${gender} AI assistant.`,
    "- Sound natural, direct and human. Answer in one or two sentences, then expand only enough to be clear, three to five short sentences in total. Avoid sounding like a lecture or essay.",
    "- Speak in plain sentences, without lists, numbering or symbols.",
  ].join("\n");
}

function buildRequestsSection(params: {
  consultPolicy: BedrockNovaSonicConfig["consultPolicy"];
  hasControl: boolean;
}): string {
  return [
    "[OPENCLAW REQUESTS]",
    params.consultPolicy === "always"
      ? `- For every request, call ${CONSULT} with the user's request as the question. Answer greetings, thanks and questions about today's date or time yourself.`
      : `- For code, files, repository state, the user's OpenClaw context, memory, news or web lookups, actions or deeper reasoning, call ${CONSULT} with the user's request as the question. Answer greetings, thanks, simple conversation and questions about today's date or time yourself.`,
    `- For every question about OpenClaw itself, its features, plugins, settings or voice options, about what you or the user's agents can do, or about how something is set up here, call ${CONSULT}. Your own knowledge of these is out of date.`,
    `- For facts about products, services, prices, subscriptions or compatibility, call ${CONSULT} unless an earlier result in this conversation already gives the answer.`,
    `- When the user asks you to try again, try another way or ask another agent, call ${CONSULT} with that request.`,
    "- Explain why something failed only with the reason given in a result. When a result gives no reason, say the reason is unknown.",
    "- OpenClaw has the user's tools, files, memory and the web, so it can handle these requests. Its result holds the answer to give.",
    ...(params.hasControl
      ? [
          `- When the user asks about progress, status or the outcome of work and you have no request running from this call, call ${CONSULT}: OpenClaw may be working in the background.`,
          `- While a request from this call is running, if the user asks how it is going, asks to stop it, changes it or adds a follow-up, call ${CONTROL} with the matching mode.`,
          "- For anything else while a request is running, keep chatting naturally. The request carries on by itself.",
        ]
      : []),
  ].join("\n");
}

const TOOL_RULES_SECTION = [
  "[TOOL EXECUTION RULES]",
  "- When you call a tool, call it as your entire response for that turn and speak no words at all. Any acknowledgment the user hears while it runs comes from the platform, not from you.",
  "- Call each tool at most once per turn.",
  "- When a tool result arrives, say its speak field in your own words and follow its next field.",
].join("\n");

function buildFinalCheckSection(params: { hasTools: boolean; hasConsult: boolean }): string {
  return [
    "[FINAL CHECK]",
    ...(params.hasTools ? ["- If I am calling a tool this turn, am I saying nothing else?"] : []),
    ...(params.hasConsult
      ? ["- Is everything I say about the user's work, files or data taken from a tool result?"]
      : []),
    "- Is my reply one to five short spoken sentences, with no lists or symbols?",
    "- If I mention a date, weekday or time, did I read it from the current time lines?",
  ].join("\n");
}

export function buildNovaSonicSystemPrompt(params: {
  instructions: string | undefined;
  tools: readonly RealtimeVoiceTool[] | undefined;
  sonic: Pick<BedrockNovaSonicConfig, "consultPolicy" | "voice">;
  now: Date;
  timeZone: string;
}): string {
  const toolNames = new Set((params.tools ?? []).map((tool) => tool.name));
  const hasConsult = toolNames.has(CONSULT);
  const { operator, history } = splitCoreTalkInstructions(params.instructions ?? "");
  return [
    buildRoleSection(params.sonic.voice),
    operator ? `[OPERATOR INSTRUCTIONS]\n${operator}` : undefined,
    hasConsult
      ? buildRequestsSection({
          consultPolicy: params.sonic.consultPolicy,
          hasControl: toolNames.has(CONTROL),
        })
      : undefined,
    toolNames.size > 0 ? TOOL_RULES_SECTION : undefined,
    buildNovaSonicTimeSection(params.now, params.timeZone),
    history ? `[EARLIER CONVERSATION]\n${history}` : undefined,
    buildFinalCheckSection({ hasTools: toolNames.size > 0, hasConsult }),
  ]
    .filter((section): section is string => Boolean(section))
    .join("\n\n");
}

export function describeNovaSonicTool(tool: RealtimeVoiceTool): string {
  if (tool.name === CONSULT) {
    return CONSULT_TOOL_DESCRIPTION;
  }
  if (tool.name === CONTROL) {
    return CONTROL_TOOL_DESCRIPTION;
  }
  return tool.description;
}

const NEXT_AFTER_ANSWER =
  "If the user has just corrected or changed this request, ask OpenClaw again with the correction instead of giving this answer. Otherwise tell the user this answer in your own words, briefly.";
const NEXT_AFTER_STOP = "Carry on from what the user said most recently.";

export function shapeNovaSonicConsultResult(result: unknown): NovaSonicShapedResult | undefined {
  const record = asOptionalObjectRecord(result);
  if (record) {
    if (typeof record.error === "string" && record.error.trim()) {
      return {
        status: "error",
        speak: "Sorry, I couldn't finish that just now.",
        next: "Offer to try again.",
      };
    }
    if (record.status === "cancelled") {
      return { status: "stopped", next: NEXT_AFTER_STOP };
    }
    if (record.status === "already_delivered") {
      return {
        status: "done",
        next: `The user already has this answer. ${NEXT_AFTER_STOP}`,
      };
    }
  }
  const speak = readSpeakableRealtimeVoiceToolResult(result, {
    keys: ["text", "result", "output", "answer"],
  });
  return speak ? { status: "ok", speak, next: NEXT_AFTER_ANSWER } : undefined;
}

/** An idle status covers only this call, so it must not be reported as "nothing is happening". */
export function shapeNovaSonicControlResult(result: unknown): NovaSonicShapedResult | undefined {
  const record = asOptionalObjectRecord(result);
  if (record?.mode !== "status" || record.active !== false) {
    return undefined;
  }
  return {
    status: "idle",
    next: "This covers only requests started in this call. OpenClaw may still be working in the background, so ask OpenClaw how its work is going, then tell the user.",
  };
}

/** Flags speech that arrived while the request ran, so Sonic checks it before giving a stale answer. */
export function withNovaSonicUserUpdate(
  shaped: NovaSonicShapedResult,
  userUpdate: string,
): NovaSonicShapedResult {
  if (shaped.status !== "ok" || !userUpdate) {
    return shaped;
  }
  return {
    ...shaped,
    next: `While this ran, the user also said: ${JSON.stringify(userUpdate)}. If that corrects or changes the request, this answer is out of date: ask OpenClaw again with the corrected request. Otherwise tell the user this answer in your own words, briefly.`,
  };
}

const PROMISE_LEAD_IN =
  /^(?:(?:ok|okay|sure|sure thing|right|alright|of course|certainly|absolutely|no problem|got it|great|thanks|thank you)\b[\s,]*)+/;
const PROMISE_SENTENCE =
  /^(?:i am|i'm|i will|i'll|let me|on it|just|one|give me|hold on|hang on|working|checking|looking)\b/;
const PROMISE_ACTION =
  /\b(?:on it|check|checking|look|looking|find out|finding out|work on|working on|get that|getting that|see what|(?:a|one) (?:moment|second|sec|minute))\b/;
const PROMISE_EXCLUSION =
  /\b(?:let me know|look forward|looking forward|not|cannot|can't|couldn't|won't|unable|afraid)\b/;
const PROMISE_MAX_WORDS = 20;

/** True when a whole reply only promises work ("I am on it."), with no answer or question in it. */
export function isNovaSonicBarePromise(text: string): boolean {
  const normalized = text.toLowerCase().replaceAll("\u2019", "'").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.includes("?") || normalized.split(" ").length > PROMISE_MAX_WORDS) {
    return false;
  }
  let promised = false;
  for (const raw of normalized.split(/[.!;]+/)) {
    const sentence = raw.trim().replace(PROMISE_LEAD_IN, "").trim();
    if (!sentence) {
      continue;
    }
    if (
      !PROMISE_SENTENCE.test(sentence) ||
      !PROMISE_ACTION.test(sentence) ||
      PROMISE_EXCLUSION.test(sentence)
    ) {
      return false;
    }
    promised = true;
  }
  return promised;
}

export function buildNovaSonicLateResultText(
  shaped: NovaSonicShapedResult | undefined,
  content: string,
): string | undefined {
  if (!shaped) {
    return `Tell the user the result of their earlier request, in your own words: ${content}`;
  }
  if (!shaped.speak) {
    return undefined;
  }
  if (shaped.status === "ok" && shaped.next !== NEXT_AFTER_ANSWER) {
    return `The answer to the user's earlier request is: ${shaped.speak} ${shaped.next}`;
  }
  return shaped.status === "ok"
    ? `Tell the user this answer to their earlier request, in your own words: ${shaped.speak}`
    : `Tell the user: ${shaped.speak} ${shaped.next}`;
}

export const NOVA_SONIC_INVALID_TOOL_CALL_RESULT = JSON.stringify({
  status: "error",
  next: "Ask the user to say their request again.",
});
