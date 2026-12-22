import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import type {
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import amazonBedrockPlugin from "./index.js";
import {
  BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
  BEDROCK_NOVA_SONIC_VOICES,
  resolveBedrockNovaSonicConfig,
} from "./nova-sonic-config.js";
import type { NovaSonicInputEvent, NovaSonicOutputEvent } from "./nova-sonic-protocol.js";
import {
  createBedrockNovaSonicRealtimeVoiceProvider,
  hasBedrockSigV4EnvMarker,
} from "./nova-sonic-provider.js";
import { resolveBedrockNovaSonicRuntimeTarget } from "./nova-sonic-runtime.js";
import type { NovaSonicStream, NovaSonicStreamClientFactory } from "./nova-sonic-stream.js";
import { decodeNovaSonicOutput, toNovaSonicError } from "./nova-sonic-stream.js";

class FakeNovaSonicStream implements NovaSonicStream {
  ready: Promise<void> = Promise.resolve();
  readonly sent: NovaSonicInputEvent[];
  ended = false;
  aborted = false;
  private readonly queue: Array<NovaSonicOutputEvent | { error: Error } | { done: true }> = [];
  private wake: (() => void) | undefined;

  constructor(
    readonly modelId: string,
    initialEvents: readonly NovaSonicInputEvent[],
  ) {
    this.sent = [...initialEvents];
  }

  send(event: NovaSonicInputEvent): void {
    if (!this.ended) {
      this.sent.push(event);
    }
  }

  end(): void {
    this.ended = true;
  }

  abort(): void {
    this.aborted = true;
    this.finish();
  }

  emit(event: NovaSonicOutputEvent): void {
    this.queue.push(event);
    this.wake?.();
  }

  finish(error?: Error): void {
    this.queue.push(error ? { error } : { done: true });
    this.wake?.();
  }

  sentOfType(type: string): Array<Record<string, unknown>> {
    return this.sent
      .map((entry) => entry.event[type] as Record<string, unknown> | undefined)
      .filter((entry): entry is Record<string, unknown> => entry !== undefined);
  }

  events: AsyncIterable<NovaSonicOutputEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<NovaSonicOutputEvent>> => {
        while (this.queue.length === 0) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
        }
        const item = this.queue.shift()!;
        if ("error" in item) {
          throw item.error;
        }
        if ("done" in item) {
          return { done: true, value: undefined };
        }
        return { done: false, value: item };
      },
    }),
  };
}

function createFakeStreams() {
  const streams: FakeNovaSonicStream[] = [];
  const destroy = vi.fn();
  const factory: NovaSonicStreamClientFactory = {
    open: vi.fn(async ({ modelId, initialEvents }) => {
      const stream = new FakeNovaSonicStream(modelId, initialEvents);
      streams.push(stream);
      return stream;
    }),
    destroy,
  };
  return { factory, streams, destroy };
}

const flush = async () => {
  for (let index = 0; index < 200; index += 1) {
    await Promise.resolve();
  }
};

const consultTool: RealtimeVoiceTool = {
  type: "function",
  name: "openclaw_agent_consult",
  description: "Ask OpenClaw",
  parameters: {
    type: "object",
    properties: { question: { type: "string" } },
    required: ["question"],
  },
};

function createHarness(
  options: {
    providerConfig?: Record<string, unknown>;
    cfg?: OpenClawConfig;
    tools?: RealtimeVoiceTool[];
    instructions?: string;
  } = {},
) {
  const { factory, streams, destroy } = createFakeStreams();
  const logger = { warn: vi.fn() };
  const callbacks = {
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    onTranscript: vi.fn(),
    onToolCall: vi.fn(),
    onResponseDone: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    onEvent: vi.fn(),
  };
  const targets: unknown[] = [];
  const provider = createBedrockNovaSonicRealtimeVoiceProvider({
    logger,
    createStreams: (target) => {
      targets.push(target);
      return factory;
    },
    timing: {
      softMs: 60_000,
      hardMs: 90_000,
      checkIntervalMs: 1_000,
      userSilenceMs: 800,
      connectionLimitMs: 120_000,
      retryDelayMs: 5_000,
      retireGraceMs: 2_000,
      readyTimeoutMs: 3_000,
    },
  });
  const request: RealtimeVoiceBridgeCreateRequest = {
    ...callbacks,
    cfg: options.cfg,
    providerConfig: options.providerConfig ?? {},
    instructions: options.instructions ?? "Be brief.",
    tools: options.tools ?? [consultTool],
  };
  const bridge = provider.createBridge(request);
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  };
  return { bridge, provider, streams, destroy, factory, callbacks, targets, advance, logger };
}

const userTranscript = (contentId: string, text: string): NovaSonicOutputEvent[] => [
  {
    contentStart: {
      contentId,
      type: "TEXT",
      role: "USER",
      additionalModelFields: '{"generationStage":"FINAL"}',
    },
  },
  { textOutput: { contentId, content: text } },
  { contentEnd: { contentId, type: "TEXT", stopReason: "END_TURN" } },
];

const assistantText = (
  contentId: string,
  stage: "FINAL" | "SPECULATIVE",
  text: string,
): NovaSonicOutputEvent[] => [
  {
    contentStart: {
      contentId,
      type: "TEXT",
      role: "ASSISTANT",
      additionalModelFields: JSON.stringify({ generationStage: stage }),
    },
  },
  { textOutput: { contentId, content: text } },
  { contentEnd: { contentId, type: "TEXT", stopReason: "PARTIAL_TURN" } },
];

const pcm = (samples: number, amplitude = 0) => {
  const buffer = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(index % 2 === 0 ? amplitude : -amplitude, index * 2);
  }
  return buffer;
};

const tone = (samples: number, amplitude: number) => {
  const buffer = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(
      Math.round(amplitude * Math.sin((2 * Math.PI * 440 * index) / 24_000)),
      index * 2,
    );
  }
  return buffer;
};

function emitAll(stream: FakeNovaSonicStream, events: NovaSonicOutputEvent[]) {
  for (const event of events) {
    stream.emit(event);
  }
}

async function connect(harness: ReturnType<typeof createHarness>) {
  await harness.bridge.connect();
  await flush();
  return harness.streams[0]!;
}

describe("amazon-bedrock Nova Sonic realtime voice registration", () => {
  it("registers a gateway-relay realtime voice provider beside the text provider", () => {
    const { api, providers, realtimeVoiceProviders } = createCapturedPluginRegistration();
    amazonBedrockPlugin.register(api);

    expect(providers.map((provider) => provider.id)).toEqual(["amazon-bedrock"]);
    expect(realtimeVoiceProviders).toHaveLength(1);
    const voice = realtimeVoiceProviders[0]!;
    expect(voice.id).toBe("amazon-bedrock");
    expect(voice.defaultModel).toBe(BEDROCK_NOVA_SONIC_DEFAULT_MODEL);
    expect(voice.capabilities).toMatchObject({
      transports: ["gateway-relay"],
      supportsBargeIn: true,
      handlesInputAudioBargeIn: true,
      supportsToolCalls: true,
    });
    expect(voice.capabilities?.inputAudioFormats).toEqual([
      { encoding: "pcm16", sampleRateHz: 24_000, channels: 1 },
    ]);
  });

  it("reports configured only for SigV4 credential sources, never a Bedrock API key", async () => {
    const make = (env: NodeJS.ProcessEnv, hasCredentials = false) =>
      createBedrockNovaSonicRealtimeVoiceProvider({
        env,
        hasCredentials: async () => hasCredentials,
      });
    const profileCfg = {
      plugins: {
        entries: {
          "amazon-bedrock": { config: { realtimeVoice: { awsProfile: "bedrock-sonic" } } },
        },
      },
    } as unknown as OpenClawConfig;
    const bearerOnly = { AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key" };

    expect(make(bearerOnly).isConfigured({ providerConfig: {} })).toBe(false);
    await expect(make(bearerOnly).isConfiguredAsync?.({ providerConfig: {} })).resolves.toBe(false);
    expect(make(bearerOnly).isConfigured({ cfg: profileCfg, providerConfig: {} })).toBe(true);
    expect(make(bearerOnly).isConfigured({ providerConfig: { awsProfile: "bedrock-sonic" } })).toBe(
      true,
    );
    expect(make({ AWS_PROFILE: "default" }).isConfigured({ providerConfig: {} })).toBe(true);
    expect(
      make({ AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret" }).isConfigured({
        providerConfig: {},
      }),
    ).toBe(true);
    expect(make({}).isConfigured({ providerConfig: {} })).toBe(false);
    await expect(make({}, true).isConfiguredAsync?.({ providerConfig: {} })).resolves.toBe(true);
  });
});

describe("amazon-bedrock Nova Sonic auth markers", () => {
  it.each([
    [{}, false],
    [{ AWS_BEARER_TOKEN_BEDROCK: "token" }, false],
    [{ AWS_PROFILE: "  " }, false],
    [{ AWS_ACCESS_KEY_ID: "id" }, false],
    [{ AWS_WEB_IDENTITY_TOKEN_FILE: "/token" }, false],
    [{ AWS_PROFILE: "default" }, true],
    [{ AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret" }, true],
    [{ AWS_WEB_IDENTITY_TOKEN_FILE: "/token", AWS_ROLE_ARN: "arn:aws:iam::1:role/r" }, true],
    [{ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials" }, true],
    [{ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" }, true],
  ])("treats %j as a SigV4 source: %s", (env, expected) => {
    expect(hasBedrockSigV4EnvMarker(env)).toBe(expected);
  });
});

describe("amazon-bedrock Nova Sonic config", () => {
  it("merges plugin defaults with Talk provider overrides", () => {
    const config = resolveBedrockNovaSonicConfig({
      pluginConfig: {
        realtimeVoice: { voice: "amy", temperature: 0.3, consultPolicy: "always", maxTokens: 2048 },
      },
      rawConfig: { voice: "Tiffany", topP: 0.5, endpointingSensitivity: "low" },
    });

    expect(config).toEqual({
      model: BEDROCK_NOVA_SONIC_DEFAULT_MODEL,
      voice: "tiffany",
      temperature: 0.3,
      topP: 0.5,
      maxTokens: 2048,
      endpointingSensitivity: "LOW",
      consultPolicy: "always",
    });
    expect(
      resolveBedrockNovaSonicConfig({
        pluginConfig: { realtimeVoice: { awsProfile: " bedrock-sonic " } },
        rawConfig: {},
      }).awsProfile,
    ).toBe("bedrock-sonic");
    expect(
      resolveBedrockNovaSonicConfig({
        pluginConfig: { realtimeVoice: { awsProfile: "bedrock-sonic" } },
        rawConfig: { awsProfile: "other" },
      }).awsProfile,
    ).toBe("other");
  });

  it("rejects voices Nova Sonic does not offer", () => {
    expect(() =>
      resolveBedrockNovaSonicConfig({ pluginConfig: undefined, rawConfig: { voice: "joanna" } }),
    ).toThrow(
      `voice "joanna" is not supported. Use one of: ${BEDROCK_NOVA_SONIC_VOICES.join(", ")}`,
    );
    expect(() =>
      resolveBedrockNovaSonicConfig({ pluginConfig: undefined, rawConfig: { temperature: 2 } }),
    ).toThrow("temperature must be a number from 0 to 1");
    expect(() =>
      resolveBedrockNovaSonicConfig({ pluginConfig: undefined, rawConfig: { consultPolicy: "x" } }),
    ).toThrow('consultPolicy "x" is not supported');
  });

  it("resolves the region the same way as the Bedrock text provider", () => {
    const cfg = {
      models: {
        providers: {
          "amazon-bedrock": { baseUrl: "https://bedrock-runtime.eu-north-1.amazonaws.com" },
        },
      },
    } as unknown as OpenClawConfig;

    expect(resolveBedrockNovaSonicRuntimeTarget(cfg, "us-west-2")).toEqual({
      region: "eu-north-1",
      baseUrl: "https://bedrock-runtime.eu-north-1.amazonaws.com",
    });
    expect(resolveBedrockNovaSonicRuntimeTarget(undefined, "us-west-2")).toEqual({
      region: "us-west-2",
    });
    expect(resolveBedrockNovaSonicRuntimeTarget(undefined, undefined)).toEqual({});
    expect(resolveBedrockNovaSonicRuntimeTarget(cfg, "us-west-2", "bedrock-sonic")).toEqual({
      region: "eu-north-1",
      baseUrl: "https://bedrock-runtime.eu-north-1.amazonaws.com",
      awsProfile: "bedrock-sonic",
    });
  });

  it("passes the configured awsProfile to the Sonic stream client", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({
        cfg: {
          plugins: {
            entries: {
              "amazon-bedrock": {
                config: {
                  discovery: { region: "us-east-1" },
                  realtimeVoice: { awsProfile: "bedrock-sonic" },
                },
              },
            },
          },
        } as unknown as OpenClawConfig,
      });
      await connect(harness);
      expect(harness.targets).toEqual([{ region: "us-east-1", awsProfile: "bedrock-sonic" }]);
      void harness.bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses requests Nova Sonic cannot serve", () => {
    const provider = createBedrockNovaSonicRealtimeVoiceProvider({
      createStreams: () => createFakeStreams().factory,
    });
    const base = { onAudio: vi.fn(), onClearAudio: vi.fn(), providerConfig: {} };
    expect(() => provider.createBridge({ ...base, autoRespondToAudio: false })).toThrow(
      'use consultRouting: "provider-direct"',
    );
    expect(() =>
      provider.createBridge({
        ...base,
        audioFormat: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 },
      }),
    ).toThrow("PCM16 24 kHz audio only");
  });
});

describe("amazon-bedrock Nova Sonic bridge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens a session with inference config, 24 kHz voice output, tools and 16 kHz input", async () => {
    const harness = createHarness({
      providerConfig: { voice: "amy", consultPolicy: "always", endpointingSensitivity: "HIGH" },
      cfg: {
        plugins: {
          entries: { "amazon-bedrock": { config: { discovery: { region: "eu-north-1" } } } },
        },
      } as unknown as OpenClawConfig,
    });
    const stream = await connect(harness);

    expect(harness.targets).toEqual([{ region: "eu-north-1" }]);
    expect(stream.modelId).toBe("amazon.nova-2-5-sonic");
    expect(harness.callbacks.onReady).toHaveBeenCalledOnce();
    expect(stream.sentOfType("sessionStart")[0]).toEqual({
      inferenceConfiguration: { maxTokens: 1024, topP: 0.9, temperature: 0.7 },
      turnDetectionConfiguration: { endpointingSensitivity: "HIGH" },
    });
    const promptStart = stream.sentOfType("promptStart")[0]!;
    expect(promptStart.audioOutputConfiguration).toEqual({
      mediaType: "audio/lpcm",
      sampleRateHertz: 24_000,
      sampleSizeBits: 16,
      channelCount: 1,
      voiceId: "amy",
      encoding: "base64",
      audioType: "SPEECH",
    });
    expect(promptStart.toolConfiguration).toEqual({
      tools: [
        {
          toolSpec: {
            name: "openclaw_agent_consult",
            description: "Ask OpenClaw",
            inputSchema: { json: JSON.stringify(consultTool.parameters) },
          },
        },
      ],
      toolChoice: { auto: {} },
    });
    const contentStarts = stream.sentOfType("contentStart");
    expect(contentStarts[0]).toMatchObject({ type: "TEXT", role: "SYSTEM", interactive: false });
    const systemPrompt = stream.sentOfType("textInput")[0]!.content as string;
    expect(systemPrompt).toContain("Be brief.");
    expect(systemPrompt).toContain("Call openclaw_agent_consult before every substantive answer.");
    expect(contentStarts.at(-1)).toMatchObject({
      type: "AUDIO",
      role: "USER",
      interactive: true,
      audioInputConfiguration: { sampleRateHertz: 16_000, sampleSizeBits: 16, channelCount: 1 },
    });
  });

  it("adds no consult guidance under the auto policy", async () => {
    const stream = await connect(createHarness());
    expect(stream.sentOfType("textInput")[0]!.content).toBe("Be brief.");
  });

  it("resamples 24 kHz input to framed 16 kHz audio and passes 24 kHz output through", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    harness.bridge.sendAudio(pcm(4_800));
    const frames = stream
      .sentOfType("audioInput")
      .map((input) => Buffer.from(input.content as string, "base64"));
    expect(frames.every((frame) => frame.byteLength <= 2_048)).toBe(true);
    const totalSamples = frames.reduce((sum, frame) => sum + frame.byteLength / 2, 0);
    expect(totalSamples).toBeGreaterThanOrEqual(3_150);
    expect(totalSamples).toBeLessThanOrEqual(3_200);

    const output = pcm(240, 1_000);
    emitAll(stream, [
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: output.toString("base64") } },
    ]);
    await flush();
    expect(harness.callbacks.onAudio).toHaveBeenCalledWith(output);
  });

  it("queues audio sent before the session is ready", async () => {
    const harness = createHarness();
    harness.bridge.sendAudio(pcm(2_400));
    const stream = await connect(harness);
    expect(stream.sentOfType("audioInput").length).toBeGreaterThan(0);
  });

  it("emits user and assistant transcripts and completes the response at end of turn", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      ...userTranscript("u1", "What's the time?"),
      ...assistantText("s1", "SPECULATIVE", "It is noon."),
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      ...assistantText("f1", "FINAL", "It is noon."),
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
    ]);
    await flush();

    expect(harness.callbacks.onTranscript.mock.calls).toEqual([
      ["user", "What's the time?", true],
      ["assistant", "It is noon.", false],
      ["assistant", "It is noon.", true],
    ]);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "completed" });
  });

  const finalTranscripts = (harness: ReturnType<typeof createHarness>) =>
    harness.callbacks.onTranscript.mock.calls
      .filter((call) => call[2] === true)
      .map(([role, text]) => [role, text]);

  const audioTurn = (contentId: string, stopReason = "END_TURN"): NovaSonicOutputEvent[] => [
    { contentStart: { contentId, type: "AUDIO", role: "ASSISTANT" } },
    { audioOutput: { contentId, content: pcm(10, 5).toString("base64") } },
    { contentEnd: { contentId, type: "AUDIO", stopReason } },
  ];

  it("emits the assistant reply before the next question when FINAL text follows the audio", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      ...userTranscript("u1", "What's the answer to life?"),
      ...assistantText("s1", "SPECULATIVE", "Forty two."),
      ...audioTurn("a1"),
    ]);
    await flush();
    expect(finalTranscripts(harness)).toEqual([["user", "What's the answer to life?"]]);
    expect(harness.callbacks.onResponseDone).not.toHaveBeenCalled();

    emitAll(stream, assistantText("f1", "FINAL", "Forty two."));
    await flush();
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "completed" });
    expect(harness.callbacks.onTranscript.mock.invocationCallOrder.at(-1)).toBeLessThan(
      harness.callbacks.onResponseDone.mock.invocationCallOrder[0]!,
    );

    emitAll(stream, [
      ...userTranscript("u2", "How did you come up with that?"),
      ...assistantText("s2", "SPECULATIVE", "A bit of Douglas Adams."),
      ...audioTurn("a2"),
      ...assistantText("f2", "FINAL", "A bit of Douglas Adams."),
      ...userTranscript("u3", "Why are you out of order?"),
    ]);
    await flush();

    expect(finalTranscripts(harness)).toEqual([
      ["user", "What's the answer to life?"],
      ["assistant", "Forty two."],
      ["user", "How did you come up with that?"],
      ["assistant", "A bit of Douglas Adams."],
      ["user", "Why are you out of order?"],
    ]);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledTimes(2);
  });

  it("falls back to the speculative text when Sonic never sends the FINAL text", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    emitAll(stream, [
      ...userTranscript("u1", "Hello?"),
      ...assistantText("s1", "SPECULATIVE", "Hi there."),
      ...audioTurn("a1"),
    ]);
    await flush();
    expect(harness.callbacks.onResponseDone).not.toHaveBeenCalled();

    await harness.advance(2_000);
    expect(finalTranscripts(harness)).toEqual([
      ["user", "Hello?"],
      ["assistant", "Hi there."],
    ]);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "completed" });
  });

  it("flushes the assistant reply before a quick follow-up and drops its late FINAL text", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      ...userTranscript("u1", "What's the answer to life?"),
      ...assistantText("s1", "SPECULATIVE", "Forty two."),
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      ...userTranscript("u2", "Why?"),
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
      ...assistantText("f1", "FINAL", "Forty two."),
      ...assistantText("s2", "SPECULATIVE", "It's a joke."),
      ...audioTurn("a2"),
      ...assistantText("f2", "FINAL", "It's a joke."),
    ]);
    await flush();

    expect(finalTranscripts(harness)).toEqual([
      ["user", "What's the answer to life?"],
      ["assistant", "Forty two."],
      ["user", "Why?"],
      ["assistant", "It's a joke."],
    ]);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledTimes(2);
  });

  it("keeps an interrupted reply before the barge-in question with only the spoken text", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      ...userTranscript("u1", "Tell me a story."),
      ...assistantText("s1", "SPECULATIVE", "Once upon a time."),
      ...audioTurn("a1", "PARTIAL_TURN"),
      ...assistantText("f1", "FINAL", "Once upon a time."),
      ...assistantText("s2", "SPECULATIVE", "There was a dragon who lived in a cave."),
      { contentStart: { contentId: "a2", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a2", content: pcm(10, 5).toString("base64") } },
      ...assistantText("m1", "FINAL", '{ "interrupted" : true }'),
      { audioOutput: { contentId: "a2", content: pcm(10, 5).toString("base64") } },
      { contentEnd: { contentId: "a2", type: "AUDIO", stopReason: "INTERRUPTED" } },
      ...assistantText("f2", "FINAL", "There was a dragon"),
      ...userTranscript("u2", "Actually, stop."),
    ]);
    await flush();

    expect(harness.callbacks.onClearAudio).toHaveBeenCalledWith("barge-in");
    expect(harness.callbacks.onAudio).toHaveBeenCalledTimes(2);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledOnce();
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "cancelled" });
    expect(finalTranscripts(harness)).toEqual([
      ["user", "Tell me a story."],
      ["assistant", "Once upon a time. There was a dragon"],
      ["user", "Actually, stop."],
    ]);
  });

  it("does not show unspoken text when the barge-in question arrives before the FINAL text", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      ...userTranscript("u1", "Tell me a story."),
      ...assistantText("s1", "SPECULATIVE", "Once upon a time."),
      ...audioTurn("a1", "PARTIAL_TURN"),
      ...assistantText("f1", "FINAL", "Once upon a time."),
      ...assistantText("s2", "SPECULATIVE", "There was a dragon who lived in a cave."),
      { contentStart: { contentId: "a2", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a2", content: pcm(10, 5).toString("base64") } },
      { contentEnd: { contentId: "a2", type: "AUDIO", stopReason: "INTERRUPTED" } },
      ...userTranscript("u2", "Actually, stop."),
      ...assistantText("f2", "FINAL", "There was a dragon"),
      ...assistantText("s3", "SPECULATIVE", "Okay."),
      ...audioTurn("a3"),
      ...assistantText("f3", "FINAL", "Okay."),
    ]);
    await flush();

    expect(finalTranscripts(harness)).toEqual([
      ["user", "Tell me a story."],
      ["assistant", "Once upon a time."],
      ["user", "Actually, stop."],
      ["assistant", "Okay."],
    ]);
    expect(harness.callbacks.onResponseDone.mock.calls).toEqual([
      [{ status: "cancelled" }],
      [{ status: "completed" }],
    ]);
  });

  it("does not leak FINAL text from a host-cancelled reply into the next reply", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    emitAll(stream, [
      ...userTranscript("u1", "Tell me a story."),
      ...assistantText("s1", "SPECULATIVE", "Once upon a time."),
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();

    harness.bridge.handleBargeIn?.({ audioPlaybackActive: true });
    emitAll(stream, [
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
      ...assistantText("f1", "FINAL", "Once upon a time."),
      ...userTranscript("u2", "Never mind."),
      ...assistantText("s2", "SPECULATIVE", "Sure."),
      ...audioTurn("a2"),
      ...assistantText("f2", "FINAL", "Sure."),
    ]);
    await flush();

    expect(finalTranscripts(harness)).toEqual([
      ["user", "Tell me a story."],
      ["user", "Never mind."],
      ["assistant", "Sure."],
    ]);
  });

  it("emits one assistant message for speculative plus final text across sentences", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    emitAll(stream, [
      ...userTranscript("u1", "What's the time?"),
      ...assistantText("s1", "SPECULATIVE", "It is noon."),
      ...audioTurn("a1", "PARTIAL_TURN"),
      ...assistantText("f1", "FINAL", "It is noon."),
      ...assistantText("s2", "SPECULATIVE", "Lunch time."),
      ...audioTurn("a2"),
      ...assistantText("f2", "FINAL", "Lunch time."),
    ]);
    await flush();

    expect(harness.callbacks.onTranscript.mock.calls).toEqual([
      ["user", "What's the time?", true],
      ["assistant", "It is noon.", false],
      ["assistant", " Lunch time.", false],
      ["assistant", "It is noon. Lunch time.", true],
    ]);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledOnce();

    await harness.advance(61_000);
    expect(harness.streams[1]!.sentOfType("textInput").map((input) => input.content)).toEqual([
      "Be brief.",
      "What's the time?",
      "It is noon. Lunch time.",
    ]);
  });

  it("stops playback on Sonic's interruption signal and drops the rest of that response", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      ...assistantText("f1", "FINAL", "Let me tell you a long"),
      {
        contentStart: {
          contentId: "t2",
          type: "TEXT",
          role: "ASSISTANT",
          additionalModelFields: '{"generationStage":"FINAL"}',
        },
      },
      { textOutput: { contentId: "t2", content: '{ "interrupted" : true }' } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "INTERRUPTED" } },
    ]);
    await flush();

    expect(harness.callbacks.onClearAudio).toHaveBeenCalledOnce();
    expect(harness.callbacks.onClearAudio).toHaveBeenCalledWith("barge-in");
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledOnce();
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "cancelled" });
    expect(harness.callbacks.onAudio).toHaveBeenCalledOnce();
    expect(harness.callbacks.onTranscript).toHaveBeenCalledWith(
      "assistant",
      "Let me tell you a long",
      true,
    );

    emitAll(stream, [
      { contentStart: { contentId: "a2", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a2", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();
    expect(harness.callbacks.onAudio).toHaveBeenCalledTimes(2);
  });

  it("handles host barge-in by cancelling the open response until Sonic ends that turn", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    emitAll(stream, [
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();

    harness.bridge.handleBargeIn?.({ audioPlaybackActive: true });
    expect(harness.callbacks.onClearAudio).toHaveBeenCalledWith("barge-in");
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "cancelled" });

    emitAll(stream, [
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
      { contentStart: { contentId: "a2", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a2", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();
    expect(harness.callbacks.onAudio).toHaveBeenCalledTimes(2);
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledOnce();
  });

  it("routes Sonic tool use to the host and returns the result on the same prompt", async () => {
    const harness = createHarness();
    const stream = await connect(harness);

    emitAll(stream, [
      {
        contentStart: { contentId: "c1", type: "TOOL", role: "TOOL" },
      },
      {
        toolUse: {
          contentId: "c1",
          toolUseId: "tool-1",
          toolName: "openclaw_agent_consult",
          content: '{"question":"weather?"}',
        },
      },
      { contentEnd: { contentId: "c1", type: "TOOL", stopReason: "TOOL_USE" } },
    ]);
    await flush();

    expect(harness.callbacks.onToolCall).toHaveBeenCalledWith({
      itemId: "tool-1",
      callId: "tool-1",
      name: "openclaw_agent_consult",
      args: { question: "weather?" },
    });

    void harness.bridge.submitToolResult("tool-1", { text: "working" }, { willContinue: true });
    expect(stream.sentOfType("toolResult")).toHaveLength(0);

    void harness.bridge.submitToolResult("tool-1", "Sunny, 21C");
    const promptName = stream.sentOfType("promptStart")[0]!.promptName;
    expect(stream.sentOfType("contentStart").at(-1)).toMatchObject({
      promptName,
      type: "TOOL",
      role: "TOOL",
      interactive: false,
      toolResultInputConfiguration: { toolUseId: "tool-1", type: "TEXT" },
    });
    expect(stream.sentOfType("toolResult")).toEqual([
      expect.objectContaining({ promptName, content: '{"result":"Sunny, 21C"}' }),
    ]);

    void harness.bridge.submitToolResult("tool-1", "duplicate");
    expect(stream.sentOfType("toolResult")).toHaveLength(1);
    expect(() => harness.bridge.submitToolResult("unknown", {})).toThrow("no matching tool call");
  });

  it("answers malformed tool arguments with an error result instead of calling the host", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    emitAll(stream, [
      { contentStart: { contentId: "c1", type: "TOOL", role: "TOOL" } },
      { toolUse: { contentId: "c1", toolUseId: "bad", toolName: "x", content: "{nope" } },
      { contentEnd: { contentId: "c1", type: "TOOL", stopReason: "TOOL_USE" } },
    ]);
    await flush();
    expect(harness.callbacks.onToolCall).not.toHaveBeenCalled();
    expect(stream.sentOfType("toolResult")[0]!.content).toBe('{"error":"Invalid tool call."}');
  });

  it("renews at a turn boundary after the soft limit and replays the conversation", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    emitAll(first, [
      ...userTranscript("u1", "Remember the code is 42."),
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      ...assistantText("f1", "FINAL", "Got it, 42."),
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
    ]);
    await flush();

    await harness.advance(59_000);
    expect(harness.streams).toHaveLength(1);
    await harness.advance(2_000);
    expect(harness.streams).toHaveLength(2);
    const second = harness.streams[1]!;

    const contentStarts = second.sentOfType("contentStart");
    expect(
      contentStarts.map((content) => [content.type, content.role, content.interactive]),
    ).toEqual([
      ["TEXT", "SYSTEM", false],
      ["TEXT", "USER", false],
      ["TEXT", "ASSISTANT", false],
      ["AUDIO", "USER", true],
    ]);
    expect(second.sentOfType("textInput").map((input) => input.content)).toEqual([
      "Be brief.",
      "Remember the code is 42.",
      "Got it, 42.",
    ]);

    expect(first.sentOfType("contentEnd").at(-1)).toMatchObject({
      contentName: first.sentOfType("contentStart").at(-1)!.contentName,
    });
    expect(first.sentOfType("promptEnd")).toHaveLength(1);
    expect(first.sentOfType("sessionEnd")).toHaveLength(1);
    expect(first.ended).toBe(true);

    const firstAudioCount = first.sentOfType("audioInput").length;
    harness.bridge.sendAudio(pcm(480));
    expect(first.sentOfType("audioInput")).toHaveLength(firstAudioCount);
    expect(second.sentOfType("audioInput").length).toBeGreaterThan(0);
    expect(harness.callbacks.onReady).toHaveBeenCalledOnce();
    expect(harness.callbacks.onClearAudio).not.toHaveBeenCalled();
  });

  it("waits for the user to stop speaking before a soft renewal", async () => {
    const harness = createHarness();
    await connect(harness);
    await harness.advance(59_500);
    harness.bridge.sendAudio(tone(4_800, 8_000));
    await harness.advance(1_000);
    expect(harness.streams).toHaveLength(1);
    await harness.advance(1_000);
    expect(harness.streams).toHaveLength(2);
  });

  it("renews at the hard limit mid-response without cutting off the assistant", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    emitAll(first, [
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();

    await harness.advance(91_000);
    expect(harness.streams).toHaveLength(2);
    const second = harness.streams[1]!;
    expect(first.ended).toBe(false);
    expect(first.sentOfType("contentEnd").at(-1)).toMatchObject({
      contentName: first.sentOfType("contentStart").at(-1)!.contentName,
    });
    expect(first.sentOfType("sessionEnd")).toHaveLength(0);

    harness.bridge.sendAudio(pcm(480));
    expect(second.sentOfType("audioInput").length).toBeGreaterThan(0);

    emitAll(first, [
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
      ...assistantText("f1", "FINAL", "and that is the story."),
      { contentEnd: { contentId: "a1", type: "AUDIO", stopReason: "END_TURN" } },
    ]);
    await flush();

    expect(harness.callbacks.onAudio).toHaveBeenCalledTimes(2);
    expect(harness.callbacks.onClearAudio).not.toHaveBeenCalled();
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "completed" });
    expect(first.ended).toBe(true);
    expect(first.sentOfType("sessionEnd")).toHaveLength(1);
  });

  it("cancels the draining response when the user speaks into the renewed session", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    emitAll(first, [
      { contentStart: { contentId: "a1", type: "AUDIO", role: "ASSISTANT" } },
      { audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } },
    ]);
    await flush();
    await harness.advance(91_000);
    const second = harness.streams[1]!;

    emitAll(second, userTranscript("u9", "Stop, different question."));
    await flush();

    expect(harness.callbacks.onClearAudio).toHaveBeenCalledWith("barge-in");
    expect(harness.callbacks.onResponseDone).toHaveBeenCalledWith({ status: "cancelled" });
    expect(first.ended).toBe(true);
    emitAll(first, [{ audioOutput: { contentId: "a1", content: pcm(10, 5).toString("base64") } }]);
    await flush();
    expect(harness.callbacks.onAudio).toHaveBeenCalledOnce();
  });

  it("delivers a tool result to the renewed session when its original stream has retired", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    emitAll(first, [
      { contentStart: { contentId: "c1", type: "TOOL", role: "TOOL" } },
      {
        toolUse: {
          contentId: "c1",
          toolUseId: "tool-1",
          toolName: "openclaw_agent_consult",
          content: "{}",
        },
      },
      { contentEnd: { contentId: "c1", type: "TOOL", stopReason: "TOOL_USE" } },
    ]);
    await flush();
    await harness.advance(91_000);
    const second = harness.streams[1]!;
    expect(first.ended).toBe(false);

    await harness.advance(30_000);
    expect(first.ended).toBe(true);

    void harness.bridge.submitToolResult("tool-1", { text: "Done." });
    expect(first.sentOfType("toolResult")).toHaveLength(0);
    const injected = second.sentOfType("textInput").at(-1)!.content as string;
    expect(injected).toContain('Result: {"text":"Done."}');
    expect(second.sentOfType("contentStart").at(-1)).toMatchObject({
      type: "TEXT",
      role: "USER",
      interactive: true,
    });
  });

  it("reconnects with replayed history when the stream fails unexpectedly", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    emitAll(first, userTranscript("u1", "Hello there."));
    await flush();

    first.finish(new Error("ModelTimeoutException"));
    await flush();

    expect(harness.streams).toHaveLength(2);
    expect(harness.streams[1]!.sentOfType("textInput").map((input) => input.content)).toEqual([
      "Be brief.",
      "Hello there.",
    ]);
    expect(harness.callbacks.onClose).not.toHaveBeenCalled();
    expect(harness.bridge.isConnected()).toBe(true);
  });

  it("surfaces the AWS error name and message and logs it with the session id", async () => {
    const harness = createHarness();
    const open = harness.factory.open;
    const denied = Object.assign(new Error("This operation does not support API Keys"), {
      name: "AccessDeniedException",
      $metadata: { httpStatusCode: 403, requestId: "req-123" },
    });
    harness.factory.open = async (params) => {
      const stream = (await open(params)) as FakeNovaSonicStream;
      stream.ready = Promise.reject(denied);
      return stream;
    };

    const failure = await harness.bridge.connect().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Nova Sonic: AccessDeniedException: This operation does not support API Keys",
    );
    expect(failure).toMatchObject({ name: "AccessDeniedException", status: 403 });
    expect((failure as Error).cause).toBe(denied);
    expect(harness.logger.warn).toHaveBeenCalledOnce();
    expect(harness.logger.warn.mock.calls[0]![0]).toMatch(
      /^Amazon Nova Sonic session [0-9a-f-]{36} connect failed: Nova Sonic: AccessDeniedException: This operation does not support API Keys requestId=req-123$/,
    );
  });

  it("reports mid-session stream failures with the AWS error name and gives up after retries", async () => {
    const harness = createHarness();
    const first = await connect(harness);
    const open = harness.factory.open;
    harness.factory.open = async (params) => {
      const stream = (await open(params)) as FakeNovaSonicStream;
      stream.ready = Promise.reject(
        Object.assign(new Error("Could not load credentials from any providers"), {
          name: "CredentialsProviderError",
        }),
      );
      return stream;
    };

    first.finish(
      Object.assign(new Error("Model is not ready"), {
        name: "ModelNotReadyException",
        $metadata: { httpStatusCode: 429 },
      }),
    );
    await harness.advance(0);

    const messages = harness.callbacks.onError.mock.calls.map(
      ([error]) => (error as Error).message,
    );
    expect(messages).toContain(
      "Nova Sonic: CredentialsProviderError: Could not load credentials from any providers",
    );
    expect(messages.at(-1)).toBe("Nova Sonic: ModelNotReadyException: Model is not ready");
    expect(
      harness.callbacks.onError.mock.calls.find(([error]) =>
        (error as Error).message.includes("CredentialsProviderError"),
      )?.[0],
    ).toMatchObject({ name: "CredentialsProviderError", status: 401 });
    expect(harness.callbacks.onClose).toHaveBeenCalledWith("error");
    const logged = harness.logger.warn.mock.calls.map(([line]) => line as string);
    expect(logged[0]).toContain(
      "generation 1 stream failed: Nova Sonic: ModelNotReadyException: Model is not ready",
    );
    expect(logged.slice(1).every((line) => line.includes(" reconnect failed: "))).toBe(true);
  });

  it("fails the connect when Bedrock rejects the stream", async () => {
    const harness = createHarness();
    const open = harness.factory.open;
    harness.factory.open = async (params) => {
      const stream = (await open(params)) as FakeNovaSonicStream;
      stream.ready = Promise.reject(new Error("AccessDeniedException: not authorized"));
      return stream;
    };
    await expect(harness.bridge.connect()).rejects.toThrow("AccessDeniedException");
    expect(harness.streams[0]!.aborted).toBe(true);
    expect(harness.callbacks.onReady).not.toHaveBeenCalled();
  });

  it("starts streaming audio even if Bedrock is slow to acknowledge the stream", async () => {
    const harness = createHarness();
    const open = harness.factory.open;
    harness.factory.open = async (params) => {
      const stream = (await open(params)) as FakeNovaSonicStream;
      stream.ready = new Promise(() => {});
      return stream;
    };
    const connecting = harness.bridge.connect();
    await harness.advance(3_000);
    await connecting;
    harness.bridge.sendAudio(pcm(480));
    expect(harness.streams[0]!.sentOfType("audioInput").length).toBeGreaterThan(0);
  });

  it("closes the session gracefully", async () => {
    const harness = createHarness();
    const stream = await connect(harness);
    void harness.bridge.close();
    expect(stream.sentOfType("promptEnd")).toHaveLength(1);
    expect(stream.sentOfType("sessionEnd")).toHaveLength(1);
    expect(stream.ended).toBe(true);
    expect(harness.callbacks.onClose).toHaveBeenCalledWith("completed");
    expect(harness.bridge.isConnected()).toBe(false);
    await harness.advance(2_000);
    expect(harness.destroy).toHaveBeenCalled();
  });

  describe("host output cancellation", () => {
    it("confirms a host cancel after Sonic finished generating so the next reply still plays", async () => {
      const harness = createHarness();
      const stream = await connect(harness);
      emitAll(stream, [
        ...userTranscript("u1", "Tell me a story."),
        ...assistantText("s1", "SPECULATIVE", "Once upon a time."),
        ...audioTurn("a1"),
        ...assistantText("f1", "FINAL", "Once upon a time."),
      ]);
      await flush();
      expect(harness.callbacks.onResponseDone.mock.calls).toEqual([[{ status: "completed" }]]);

      harness.bridge.handleBargeIn?.({ audioPlaybackActive: true });
      expect(harness.callbacks.onClearAudio).toHaveBeenCalledWith("barge-in");
      expect(harness.callbacks.onResponseDone.mock.calls).toEqual([
        [{ status: "completed" }],
        [{ status: "cancelled" }],
      ]);

      emitAll(stream, [
        ...userTranscript("u2", "Something shorter."),
        ...assistantText("s2", "SPECULATIVE", "Sure."),
        ...audioTurn("a2"),
        ...assistantText("f2", "FINAL", "Sure."),
      ]);
      await flush();
      expect(harness.callbacks.onAudio).toHaveBeenCalledTimes(2);
      expect(harness.callbacks.onResponseDone.mock.calls.at(-1)).toEqual([{ status: "completed" }]);
      expect(finalTranscripts(harness).at(-1)).toEqual(["assistant", "Sure."]);
    });

    it("leaves Sonic's state alone when the host reports no playback", async () => {
      const harness = createHarness();
      await connect(harness);
      harness.bridge.handleBargeIn?.();
      expect(harness.callbacks.onClearAudio).not.toHaveBeenCalled();
      expect(harness.callbacks.onResponseDone).not.toHaveBeenCalled();
    });
  });
});

describe("amazon-bedrock Nova Sonic stream decoding", () => {
  it("decodes event chunks and surfaces Bedrock stream exceptions", async () => {
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    async function* body() {
      yield { chunk: { bytes: encode({ event: { completionStart: { completionId: "c" } } }) } };
      yield { throttlingException: { message: "slow down", name: "ThrottlingException" } };
    }
    const events: NovaSonicOutputEvent[] = [];
    await expect(
      (async () => {
        for await (const event of decodeNovaSonicOutput(body() as never)) {
          events.push(event);
        }
      })(),
    ).rejects.toThrow("Nova Sonic: ThrottlingException: slow down");
    expect(events).toEqual([{ completionStart: { completionId: "c" } }]);
  });

  it("keeps the HTTP status of Bedrock exceptions thrown inside the stream", () => {
    const inStream = toNovaSonicError(
      Object.assign(new Error("Prompt must have at least one audio content"), {
        name: "ValidationException",
      }),
    );
    expect(inStream.message).toBe(
      "Nova Sonic: ValidationException: Prompt must have at least one audio content",
    );
    expect(inStream.status).toBe(400);
    expect(
      toNovaSonicError(Object.assign(new Error("denied"), { name: "AccessDeniedException" }))
        .status,
    ).toBe(403);
    const plain = toNovaSonicError(new Error("socket hang up"));
    expect(plain.name).toBe("Error");
    expect(plain.message).toBe("Nova Sonic: socket hang up");
    expect(plain.status).toBeUndefined();
  });
});
