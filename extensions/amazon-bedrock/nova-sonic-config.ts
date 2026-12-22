import type { RealtimeVoiceProviderConfig } from "openclaw/plugin-sdk/realtime-voice";
import {
  asOptionalObjectRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const BEDROCK_NOVA_SONIC_PROVIDER_ID = "amazon-bedrock";
export const BEDROCK_NOVA_SONIC_DEFAULT_MODEL = "amazon.nova-2-5-sonic";
export const BEDROCK_NOVA_SONIC_MODELS = [
  BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
  "amazon.nova-2-sonic-v1:0",
] as const;

export const BEDROCK_NOVA_SONIC_VOICES = [
  "matthew",
  "tiffany",
  "amy",
  "olivia",
  "kiara",
  "arjun",
  "ambre",
  "florian",
  "beatrice",
  "lorenzo",
  "tina",
  "lennart",
  "lupe",
  "carlos",
  "carolina",
  "leo",
] as const;
type BedrockNovaSonicVoice = (typeof BEDROCK_NOVA_SONIC_VOICES)[number];
const BEDROCK_NOVA_SONIC_DEFAULT_VOICE: BedrockNovaSonicVoice = "matthew";

const BEDROCK_NOVA_SONIC_CONSULT_POLICIES = ["auto", "always"] as const;
type BedrockNovaSonicConsultPolicy = (typeof BEDROCK_NOVA_SONIC_CONSULT_POLICIES)[number];

const BEDROCK_NOVA_SONIC_ENDPOINTING_SENSITIVITIES = ["HIGH", "MEDIUM", "LOW"] as const;
type BedrockNovaSonicEndpointingSensitivity =
  (typeof BEDROCK_NOVA_SONIC_ENDPOINTING_SENSITIVITIES)[number];

const BEDROCK_NOVA_SONIC_DEFAULT_MAX_TOKENS = 1024;
const BEDROCK_NOVA_SONIC_DEFAULT_TOP_P = 0.9;
const BEDROCK_NOVA_SONIC_DEFAULT_TEMPERATURE = 0.7;
const BEDROCK_NOVA_SONIC_DEFAULT_ACKNOWLEDGE_AFTER_MS = 1_200;
const BEDROCK_NOVA_SONIC_MAX_ACKNOWLEDGE_AFTER_MS = 30_000;

export type BedrockNovaSonicConfig = {
  model: string;
  voice: BedrockNovaSonicVoice;
  temperature: number;
  topP: number;
  maxTokens: number;
  endpointingSensitivity?: BedrockNovaSonicEndpointingSensitivity;
  consultPolicy: BedrockNovaSonicConsultPolicy;
  acknowledgeAfterMs: number;
  awsProfile?: string;
};

const CONFIG_PATH = "plugins.entries.amazon-bedrock.config.realtimeVoice";

function readNumber(
  raw: Record<string, unknown>,
  key: "temperature" | "topP",
  fallback: number,
): number {
  const value = raw[key];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Amazon Nova Sonic ${key} must be a number from 0 to 1`);
  }
  return value;
}

function readMaxTokens(raw: Record<string, unknown>): number {
  const value = raw.maxTokens;
  if (value === undefined || value === null) {
    return BEDROCK_NOVA_SONIC_DEFAULT_MAX_TOKENS;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Amazon Nova Sonic maxTokens must be a positive integer");
  }
  return value;
}

function readAcknowledgeAfterMs(raw: Record<string, unknown>): number {
  const value = raw.acknowledgeAfterMs;
  if (value === undefined || value === null) {
    return BEDROCK_NOVA_SONIC_DEFAULT_ACKNOWLEDGE_AFTER_MS;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > BEDROCK_NOVA_SONIC_MAX_ACKNOWLEDGE_AFTER_MS
  ) {
    throw new Error(
      `Amazon Nova Sonic acknowledgeAfterMs must be an integer from 0 to ${BEDROCK_NOVA_SONIC_MAX_ACKNOWLEDGE_AFTER_MS}`,
    );
  }
  return value;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
  normalize: (value: string) => string,
): T | undefined {
  const text = normalizeOptionalString(value);
  if (!text) {
    return undefined;
  }
  const normalized = normalize(text);
  const match = allowed.find((candidate) => candidate === normalized);
  if (!match) {
    throw new Error(
      `Amazon Nova Sonic ${label} "${text}" is not supported. Use one of: ${allowed.join(", ")}`,
    );
  }
  return match;
}

function readBedrockNovaSonicPluginDefaults(
  pluginConfig: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return asOptionalObjectRecord(pluginConfig?.realtimeVoice) ?? {};
}

function readNestedProviderConfig(rawConfig: RealtimeVoiceProviderConfig): Record<string, unknown> {
  const raw = asOptionalObjectRecord(rawConfig) ?? {};
  const providers = asOptionalObjectRecord(raw.providers);
  return (
    asOptionalObjectRecord(providers?.[BEDROCK_NOVA_SONIC_PROVIDER_ID]) ??
    asOptionalObjectRecord(raw[BEDROCK_NOVA_SONIC_PROVIDER_ID]) ??
    raw
  );
}

function normalizeBedrockNovaSonicConfig(
  rawConfig: RealtimeVoiceProviderConfig,
  pluginDefaults: Record<string, unknown> = {},
): BedrockNovaSonicConfig {
  const overrides = Object.fromEntries(
    Object.entries(readNestedProviderConfig(rawConfig)).filter(
      ([, value]) => value !== undefined && value !== null && value !== "",
    ),
  );
  const raw = { ...pluginDefaults, ...overrides };
  const awsProfile = normalizeOptionalString(raw.awsProfile);
  const endpointingSensitivity = readEnum(
    raw.endpointingSensitivity,
    BEDROCK_NOVA_SONIC_ENDPOINTING_SENSITIVITIES,
    "endpointingSensitivity",
    (value) => value.toUpperCase(),
  );
  return {
    model: normalizeOptionalString(raw.model) ?? BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
    voice:
      readEnum(raw.speakerVoice ?? raw.voice, BEDROCK_NOVA_SONIC_VOICES, "voice", (value) =>
        value.toLowerCase(),
      ) ?? BEDROCK_NOVA_SONIC_DEFAULT_VOICE,
    temperature: readNumber(raw, "temperature", BEDROCK_NOVA_SONIC_DEFAULT_TEMPERATURE),
    topP: readNumber(raw, "topP", BEDROCK_NOVA_SONIC_DEFAULT_TOP_P),
    maxTokens: readMaxTokens(raw),
    ...(endpointingSensitivity ? { endpointingSensitivity } : {}),
    consultPolicy:
      readEnum(raw.consultPolicy, BEDROCK_NOVA_SONIC_CONSULT_POLICIES, "consultPolicy", (value) =>
        value.toLowerCase(),
      ) ?? "auto",
    acknowledgeAfterMs: readAcknowledgeAfterMs(raw),
    ...(awsProfile ? { awsProfile } : {}),
  };
}

export function resolveBedrockNovaSonicConfig(params: {
  rawConfig: RealtimeVoiceProviderConfig;
  pluginConfig: Record<string, unknown> | undefined;
}): BedrockNovaSonicConfig {
  try {
    return normalizeBedrockNovaSonicConfig(
      params.rawConfig,
      readBedrockNovaSonicPluginDefaults(params.pluginConfig),
    );
  } catch (error) {
    throw new Error(`${(error as Error).message} (${CONFIG_PATH} or talk.realtime.providers)`, {
      cause: error,
    });
  }
}

export type BedrockNovaSonicRuntimeTarget = {
  region?: string;
  baseUrl?: string;
  awsProfile?: string;
};
