import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { resolveBedrockProviderBaseUrl, resolveBedrockProviderRegion } from "./bedrock-region.js";
import { BedrockNovaSonicVoiceBridge, type NovaSonicRenewalTiming } from "./nova-sonic-bridge.js";
import {
  BEDROCK_NOVA_SONIC_PROVIDER_ID,
  type BedrockNovaSonicConfig,
  type BedrockNovaSonicRuntimeTarget,
} from "./nova-sonic-config.js";
import {
  createBedrockNovaSonicStreamClientFactory,
  type NovaSonicStreamClientFactory,
} from "./nova-sonic-stream.js";

export type BedrockNovaSonicRuntimeDeps = {
  createStreams?: (target: BedrockNovaSonicRuntimeTarget) => NovaSonicStreamClientFactory;
  timing?: Partial<NovaSonicRenewalTiming>;
  logger?: Pick<PluginLogger, "warn">;
};

export function resolveBedrockNovaSonicRuntimeTarget(
  cfg: OpenClawConfig | undefined,
  discoveryRegion: string | undefined,
  awsProfile?: string,
): BedrockNovaSonicRuntimeTarget {
  const region =
    resolveBedrockProviderRegion(cfg, BEDROCK_NOVA_SONIC_PROVIDER_ID) ?? discoveryRegion;
  const baseUrl = resolveBedrockProviderBaseUrl(cfg, BEDROCK_NOVA_SONIC_PROVIDER_ID);
  return {
    ...(region ? { region } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(awsProfile ? { awsProfile } : {}),
  };
}

export function createBedrockNovaSonicBridge(params: {
  request: RealtimeVoiceBridgeCreateRequest;
  sonic: BedrockNovaSonicConfig;
  discoveryRegion: string | undefined;
  deps: BedrockNovaSonicRuntimeDeps;
}): RealtimeVoiceBridge {
  const createStreams = params.deps.createStreams ?? createBedrockNovaSonicStreamClientFactory;
  return new BedrockNovaSonicVoiceBridge({
    ...params.request,
    sonic: params.sonic,
    streams: createStreams(
      resolveBedrockNovaSonicRuntimeTarget(
        params.request.cfg,
        params.discoveryRegion,
        params.sonic.awsProfile,
      ),
    ),
    ...(params.deps.timing ? { timing: params.deps.timing } : {}),
    ...(params.deps.logger ? { logger: params.deps.logger } : {}),
  });
}
