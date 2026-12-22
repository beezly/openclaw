import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import { createRealtimeVoiceAudioQueue } from "openclaw/plugin-sdk/realtime-voice-audio-queue";
import {
  createLazyRealtimeVoiceBridgeLifecycle,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import {
  asOptionalObjectRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
  BEDROCK_NOVA_SONIC_MODELS,
  BEDROCK_NOVA_SONIC_PROVIDER_ID,
  BEDROCK_NOVA_SONIC_VOICES,
  resolveBedrockNovaSonicConfig,
  type BedrockNovaSonicConfig,
} from "./nova-sonic-config.js";
import type { BedrockNovaSonicRuntimeDeps } from "./nova-sonic-runtime.js";

const MAX_PENDING_USER_MESSAGES = 32;

export type BedrockNovaSonicPluginConfig = {
  discovery?: { region?: string };
  realtimeVoice?: Record<string, unknown>;
};

function readBedrockPluginConfig(
  cfg: OpenClawConfig | undefined,
): Record<string, unknown> | undefined {
  const plugins = asOptionalObjectRecord(cfg?.plugins);
  const entries = asOptionalObjectRecord(plugins?.entries);
  const entry = asOptionalObjectRecord(entries?.[BEDROCK_NOVA_SONIC_PROVIDER_ID]);
  return asOptionalObjectRecord(entry?.config);
}

function readDiscoveryRegion(pluginConfig: Record<string, unknown> | undefined) {
  return normalizeOptionalString(asOptionalObjectRecord(pluginConfig?.discovery)?.region);
}

export function hasBedrockSigV4EnvMarker(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    (env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim()) ||
    env.AWS_PROFILE?.trim() ||
    (env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim() && env.AWS_ROLE_ARN?.trim()) ||
    env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim() ||
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim(),
  );
}

async function hasBedrockSigV4Credentials(): Promise<boolean> {
  const { hasAwsSigV4Credentials } = await import("./embedding-provider.js");
  return await hasAwsSigV4Credentials();
}

function assertBedrockNovaSonicRequestSupported(req: RealtimeVoiceBridgeCreateRequest): void {
  if (req.autoRespondToAudio === false) {
    throw new Error(
      'Amazon Nova Sonic always answers spoken turns itself; use consultRouting: "provider-direct"',
    );
  }
  if (req.interruptResponseOnInputAudio === false) {
    throw new Error("Amazon Nova Sonic always interrupts its response when the user speaks");
  }
  const format = req.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ;
  if (format.encoding !== "pcm16" || format.sampleRateHz !== 24_000) {
    throw new Error("Amazon Nova Sonic realtime voice supports PCM16 24 kHz audio only");
  }
}

function createLazyBedrockNovaSonicBridge(params: {
  request: RealtimeVoiceBridgeCreateRequest;
  sonic: BedrockNovaSonicConfig;
  discoveryRegion: string | undefined;
  deps: BedrockNovaSonicRuntimeDeps;
}): RealtimeVoiceBridge {
  const pendingAudio = createRealtimeVoiceAudioQueue("reject-newest");
  const pendingUserMessages: string[] = [];
  let pendingGreeting: { instructions?: string } | undefined;
  let acceptsInput = false;
  const lifecycle = createLazyRealtimeVoiceBridgeLifecycle({
    label: "Amazon Nova Sonic",
    request: params.request,
    load: async (request) =>
      (await import("./nova-sonic-runtime.js")).createBedrockNovaSonicBridge({
        ...params,
        request,
      }),
    clearPending: () => {
      acceptsInput = false;
      pendingAudio.clear();
      pendingUserMessages.length = 0;
      pendingGreeting = undefined;
    },
    onConnected: (bridge, isCurrent) => {
      for (const chunk of pendingAudio.drain()) {
        if (!isCurrent()) {
          return;
        }
        bridge.sendAudio(chunk);
      }
      for (const message of pendingUserMessages.splice(0)) {
        bridge.sendUserMessage?.(message);
      }
      if (pendingGreeting) {
        bridge.triggerGreeting?.(pendingGreeting.instructions);
        pendingGreeting = undefined;
      }
      acceptsInput = true;
    },
  });
  const loadedBridge = () => (acceptsInput && lifecycle.isActive() ? lifecycle.bridge : undefined);
  return {
    outputAudioMode: "response",
    announcesResponseStart: false,
    supportsToolResultContinuation: false,
    supportsToolResultSuppression: false,
    handlesInputAudioBargeIn: true,
    connect: lifecycle.connect,
    sendAudio: (audio) => {
      const bridge = loadedBridge();
      if (bridge) {
        bridge.sendAudio(audio);
      } else if (lifecycle.isActive()) {
        pendingAudio.enqueue(audio);
      }
    },
    setMediaTimestamp: () => {},
    sendUserMessage: (text) => {
      const bridge = loadedBridge();
      if (bridge) {
        bridge.sendUserMessage?.(text);
        return;
      }
      if (!lifecycle.isActive()) {
        return;
      }
      if (pendingUserMessages.length >= MAX_PENDING_USER_MESSAGES) {
        params.request.onError?.(
          new Error("Amazon Nova Sonic pending user message overflow during startup"),
        );
        return;
      }
      pendingUserMessages.push(text);
    },
    triggerGreeting: (instructions) => {
      const bridge = loadedBridge();
      if (bridge) {
        bridge.triggerGreeting?.(instructions);
      } else if (lifecycle.isActive()) {
        pendingGreeting = instructions ? { instructions } : {};
      }
    },
    handleBargeIn: (options) => loadedBridge()?.handleBargeIn?.(options),
    submitToolResult: (callId, result, options) =>
      loadedBridge()?.submitToolResult(callId, result, options),
    acknowledgeMark: (markName) => loadedBridge()?.acknowledgeMark(markName),
    close: lifecycle.close,
    isConnected: () => loadedBridge()?.isConnected() ?? false,
  };
}

export function createBedrockNovaSonicRealtimeVoiceProvider(
  deps: BedrockNovaSonicRuntimeDeps & {
    hasCredentials?: () => Promise<boolean>;
    env?: NodeJS.ProcessEnv;
  } = {},
): RealtimeVoiceProviderPlugin {
  const resolveConfig = (cfg: OpenClawConfig | undefined, rawConfig: Record<string, unknown>) =>
    resolveBedrockNovaSonicConfig({ rawConfig, pluginConfig: readBedrockPluginConfig(cfg) });
  const hasSigV4Source = (cfg: OpenClawConfig | undefined, rawConfig: Record<string, unknown>) => {
    let awsProfile: string | undefined;
    try {
      awsProfile = resolveConfig(cfg, rawConfig).awsProfile;
    } catch {}
    return Boolean(awsProfile) || hasBedrockSigV4EnvMarker(deps.env ?? process.env);
  };
  return {
    id: BEDROCK_NOVA_SONIC_PROVIDER_ID,
    label: "Amazon Nova Sonic",
    aliases: ["nova-sonic", "amazon-nova-sonic"],
    defaultModel: BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
    models: BEDROCK_NOVA_SONIC_MODELS,
    voices: BEDROCK_NOVA_SONIC_VOICES,
    capabilities: {
      transports: ["gateway-relay"],
      inputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
      outputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
      supportsBargeIn: true,
      handlesInputAudioBargeIn: true,
      supportsToolCalls: true,
    },
    resolveConfig: ({ cfg, rawConfig }) => resolveConfig(cfg, rawConfig),
    resolveConfigAsync: async ({ cfg, rawConfig }) => resolveConfig(cfg, rawConfig),
    isConfigured: ({ cfg, providerConfig }) => hasSigV4Source(cfg, providerConfig),
    isConfiguredAsync: async ({ cfg, providerConfig }) =>
      hasSigV4Source(cfg, providerConfig) ||
      (await (deps.hasCredentials ?? hasBedrockSigV4Credentials)()),
    createBridge: (request) => {
      assertBedrockNovaSonicRequestSupported(request);
      const pluginConfig = readBedrockPluginConfig(request.cfg);
      return createLazyBedrockNovaSonicBridge({
        request,
        sonic: resolveBedrockNovaSonicConfig({ rawConfig: request.providerConfig, pluginConfig }),
        discoveryRegion: readDiscoveryRegion(pluginConfig),
        deps: {
          ...(deps.createStreams ? { createStreams: deps.createStreams } : {}),
          ...(deps.timing ? { timing: deps.timing } : {}),
          ...(deps.logger ? { logger: deps.logger } : {}),
        },
      });
    },
  };
}
