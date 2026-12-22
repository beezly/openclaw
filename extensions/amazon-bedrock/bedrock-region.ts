import { normalizeProviderId } from "openclaw/plugin-sdk/provider-model-shared";

const BEDROCK_RUNTIME_REGION_RE = /bedrock-runtime\.([a-z0-9-]+)\.amazonaws\./;

export function extractBedrockRegionFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  return BEDROCK_RUNTIME_REGION_RE.exec(baseUrl)?.[1];
}

export function resolveBedrockProviderBaseUrl(
  config: { models?: { providers?: Record<string, unknown> } } | undefined,
  selectedProvider: string,
): string | undefined {
  const baseUrl = (
    config?.models?.providers?.[selectedProvider] as { baseUrl?: unknown } | undefined
  )?.baseUrl;
  return typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined;
}

export function resolveBedrockProviderRegion(
  config: { models?: { providers?: Record<string, unknown> } } | undefined,
  selectedProvider: string,
): string | undefined {
  const providers = config?.models?.providers ?? {};
  const exactRegion = extractBedrockRegionFromBaseUrl(
    (providers[selectedProvider] as { baseUrl?: string } | undefined)?.baseUrl,
  );
  if (exactRegion) {
    return exactRegion;
  }
  for (const [key, value] of Object.entries(providers)) {
    if (
      key === selectedProvider ||
      normalizeProviderId(key) !== normalizeProviderId(selectedProvider)
    ) {
      continue;
    }
    const region = extractBedrockRegionFromBaseUrl((value as { baseUrl?: string }).baseUrl);
    if (region) {
      return region;
    }
  }
  return undefined;
}
