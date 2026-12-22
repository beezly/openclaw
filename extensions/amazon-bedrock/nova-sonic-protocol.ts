import type { RealtimeVoiceTool } from "openclaw/plugin-sdk/realtime-voice";
import type { BedrockNovaSonicConfig } from "./nova-sonic-config.js";
import { describeNovaSonicTool } from "./nova-sonic-prompt.js";

export const NOVA_SONIC_INPUT_SAMPLE_RATE_HZ = 16_000;
const NOVA_SONIC_OUTPUT_SAMPLE_RATE_HZ = 24_000;
const NOVA_SONIC_INPUT_FRAME_BYTES = 1_024 * 2;
const NOVA_SONIC_HISTORY_MAX_MESSAGE_CHARS = 4_000;
const NOVA_SONIC_HISTORY_MAX_TOTAL_CHARS = 40_000;

type NovaSonicRole = "SYSTEM" | "USER" | "ASSISTANT" | "TOOL";
export type NovaSonicInputEvent = { event: Record<string, unknown> };
export type NovaSonicHistoryMessage = { role: "USER" | "ASSISTANT"; text: string };

export type NovaSonicOutputEvent = {
  completionStart?: { completionId?: string };
  contentStart?: {
    contentId?: string;
    completionId?: string;
    type?: string;
    role?: string;
    additionalModelFields?: string;
  };
  textOutput?: { contentId?: string; role?: string; content?: string };
  audioOutput?: { contentId?: string; content?: string };
  toolUse?: { contentId?: string; toolUseId?: string; toolName?: string; content?: string };
  contentEnd?: { contentId?: string; type?: string; stopReason?: string };
  completionEnd?: { completionId?: string; stopReason?: string };
  usageEvent?: unknown;
};

const TEXT_CONFIGURATION = { mediaType: "text/plain" } as const;

export function buildNovaSonicSessionStart(config: BedrockNovaSonicConfig): NovaSonicInputEvent {
  return {
    event: {
      sessionStart: {
        inferenceConfiguration: {
          maxTokens: config.maxTokens,
          topP: config.topP,
          temperature: config.temperature,
        },
        ...(config.endpointingSensitivity
          ? {
              turnDetectionConfiguration: {
                endpointingSensitivity: config.endpointingSensitivity,
              },
            }
          : {}),
      },
    },
  };
}

function buildNovaSonicToolSpecs(tools: readonly RealtimeVoiceTool[] | undefined) {
  return (tools ?? []).map((tool) => ({
    toolSpec: {
      name: tool.name,
      description: describeNovaSonicTool(tool),
      inputSchema: { json: JSON.stringify(tool.parameters) },
    },
  }));
}

export function buildNovaSonicPromptStart(params: {
  promptName: string;
  config: BedrockNovaSonicConfig;
  tools?: readonly RealtimeVoiceTool[];
}): NovaSonicInputEvent {
  const tools = buildNovaSonicToolSpecs(params.tools);
  return {
    event: {
      promptStart: {
        promptName: params.promptName,
        textOutputConfiguration: TEXT_CONFIGURATION,
        audioOutputConfiguration: {
          mediaType: "audio/lpcm",
          sampleRateHertz: NOVA_SONIC_OUTPUT_SAMPLE_RATE_HZ,
          sampleSizeBits: 16,
          channelCount: 1,
          voiceId: params.config.voice,
          encoding: "base64",
          audioType: "SPEECH",
        },
        ...(tools.length > 0
          ? {
              toolUseOutputConfiguration: { mediaType: "application/json" },
              toolConfiguration: { tools, toolChoice: { auto: {} } },
            }
          : {}),
      },
    },
  };
}

export function buildNovaSonicTextContent(params: {
  promptName: string;
  contentName: string;
  role: Exclude<NovaSonicRole, "TOOL">;
  interactive: boolean;
  text: string;
}): NovaSonicInputEvent[] {
  const { promptName, contentName } = params;
  return [
    {
      event: {
        contentStart: {
          promptName,
          contentName,
          type: "TEXT",
          interactive: params.interactive,
          role: params.role,
          textInputConfiguration: TEXT_CONFIGURATION,
        },
      },
    },
    { event: { textInput: { promptName, contentName, content: params.text } } },
    { event: { contentEnd: { promptName, contentName } } },
  ];
}

export function buildNovaSonicAudioContentStart(params: {
  promptName: string;
  contentName: string;
}): NovaSonicInputEvent {
  return {
    event: {
      contentStart: {
        promptName: params.promptName,
        contentName: params.contentName,
        type: "AUDIO",
        interactive: true,
        role: "USER",
        audioInputConfiguration: {
          mediaType: "audio/lpcm",
          sampleRateHertz: NOVA_SONIC_INPUT_SAMPLE_RATE_HZ,
          sampleSizeBits: 16,
          channelCount: 1,
          audioType: "SPEECH",
          encoding: "base64",
        },
      },
    },
  };
}

export function buildNovaSonicAudioInput(params: {
  promptName: string;
  contentName: string;
  pcm16k: Buffer;
}): NovaSonicInputEvent {
  return {
    event: {
      audioInput: {
        promptName: params.promptName,
        contentName: params.contentName,
        content: params.pcm16k.toString("base64"),
      },
    },
  };
}

export function buildNovaSonicToolResult(params: {
  promptName: string;
  contentName: string;
  toolUseId: string;
  content: string;
}): NovaSonicInputEvent[] {
  const { promptName, contentName } = params;
  return [
    {
      event: {
        contentStart: {
          promptName,
          contentName,
          interactive: false,
          type: "TOOL",
          role: "TOOL",
          toolResultInputConfiguration: {
            toolUseId: params.toolUseId,
            type: "TEXT",
            textInputConfiguration: TEXT_CONFIGURATION,
          },
        },
      },
    },
    { event: { toolResult: { promptName, contentName, content: params.content } } },
    { event: { contentEnd: { promptName, contentName } } },
  ];
}

export function buildNovaSonicContentEnd(params: {
  promptName: string;
  contentName: string;
}): NovaSonicInputEvent {
  return {
    event: { contentEnd: { promptName: params.promptName, contentName: params.contentName } },
  };
}

export function buildNovaSonicPromptEnd(promptName: string): NovaSonicInputEvent {
  return { event: { promptEnd: { promptName } } };
}

export function buildNovaSonicSessionEnd(): NovaSonicInputEvent {
  return { event: { sessionEnd: {} } };
}

export function serializeNovaSonicToolResult(result: unknown): string {
  const value =
    result && typeof result === "object" && !Array.isArray(result) ? result : { result };
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (cause) {
    throw new Error("Amazon Nova Sonic tool result is not JSON-serializable", { cause });
  }
  if (typeof serialized !== "string") {
    throw new Error("Amazon Nova Sonic tool result is not JSON-serializable");
  }
  return serialized;
}

export function readNovaSonicGenerationStage(
  additionalModelFields: string | undefined,
): "FINAL" | "SPECULATIVE" | undefined {
  if (!additionalModelFields) {
    return undefined;
  }
  try {
    const stage = (JSON.parse(additionalModelFields) as { generationStage?: unknown })
      .generationStage;
    return stage === "FINAL" || stage === "SPECULATIVE" ? stage : undefined;
  } catch {
    return undefined;
  }
}

export function isNovaSonicInterruptionText(content: string | undefined): boolean {
  if (!content || !content.includes("interrupted")) {
    return false;
  }
  try {
    return (JSON.parse(content) as { interrupted?: unknown }).interrupted === true;
  } catch {
    return false;
  }
}

export function appendNovaSonicHistory(
  history: NovaSonicHistoryMessage[],
  role: NovaSonicHistoryMessage["role"],
  text: string,
): void {
  const normalized = text.trim();
  if (!normalized) {
    return;
  }
  const last = history.at(-1);
  if (last?.role === role) {
    last.text = `${last.text} ${normalized}`;
    return;
  }
  history.push({ role, text: normalized });
}

export function selectNovaSonicReplayHistory(
  history: readonly NovaSonicHistoryMessage[],
  limits = {
    maxMessageChars: NOVA_SONIC_HISTORY_MAX_MESSAGE_CHARS,
    maxTotalChars: NOVA_SONIC_HISTORY_MAX_TOTAL_CHARS,
  },
): NovaSonicHistoryMessage[] {
  const selected: NovaSonicHistoryMessage[] = [];
  let total = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message) {
      continue;
    }
    const text = message.text.slice(-limits.maxMessageChars);
    if (total + text.length > limits.maxTotalChars) {
      break;
    }
    total += text.length;
    selected.unshift({ role: message.role, text });
  }
  return selected;
}

export function frameNovaSonicInputAudio(pcm: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += NOVA_SONIC_INPUT_FRAME_BYTES) {
    frames.push(
      pcm.subarray(offset, Math.min(offset + NOVA_SONIC_INPUT_FRAME_BYTES, pcm.byteLength)),
    );
  }
  return frames;
}

export function measurePcm16Rms(pcm: Buffer): number {
  const samples = Math.floor(pcm.byteLength / 2);
  if (samples === 0) {
    return 0;
  }
  let sum = 0;
  for (let offset = 0; offset + 1 < pcm.byteLength; offset += 2) {
    const sample = pcm.readInt16LE(offset) / 32_768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}
