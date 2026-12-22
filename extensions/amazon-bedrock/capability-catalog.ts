import type { PluginCapabilityCatalogHostEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createBedrockNovaSonicRealtimeVoiceProvider } from "./nova-sonic-provider.js";

export default (() => ({
  realtimeVoiceProviders: [createBedrockNovaSonicRealtimeVoiceProvider()],
})) satisfies PluginCapabilityCatalogHostEntry;
