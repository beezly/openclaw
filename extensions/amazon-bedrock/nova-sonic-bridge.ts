import { randomUUID } from "node:crypto";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeVoiceBargeInOptions,
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceToolResultOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  canonicalizeBase64,
  createRealtimeVoiceAudioQueue,
  createStreamingPcmResampler,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import type { BedrockNovaSonicConfig } from "./nova-sonic-config.js";
import {
  buildNovaSonicLateResultText,
  buildNovaSonicSystemPrompt,
  isNovaSonicBarePromise,
  NOVA_SONIC_ACKNOWLEDGE_TEXT,
  NOVA_SONIC_INVALID_TOOL_CALL_RESULT,
  resolveNovaSonicTimeZone,
  shapeNovaSonicConsultResult,
  shapeNovaSonicControlResult,
  withNovaSonicUserUpdate,
} from "./nova-sonic-prompt.js";
import {
  appendNovaSonicHistory,
  buildNovaSonicAudioContentStart,
  buildNovaSonicAudioInput,
  buildNovaSonicContentEnd,
  buildNovaSonicPromptEnd,
  buildNovaSonicPromptStart,
  buildNovaSonicSessionEnd,
  buildNovaSonicSessionStart,
  buildNovaSonicTextContent,
  buildNovaSonicToolResult,
  frameNovaSonicInputAudio,
  isNovaSonicInterruptionText,
  measurePcm16Rms,
  NOVA_SONIC_INPUT_SAMPLE_RATE_HZ,
  readNovaSonicGenerationStage,
  selectNovaSonicReplayHistory,
  serializeNovaSonicToolResult,
  type NovaSonicHistoryMessage,
  type NovaSonicInputEvent,
  type NovaSonicOutputEvent,
} from "./nova-sonic-protocol.js";
import {
  toNovaSonicError,
  type NovaSonicError,
  type NovaSonicStream,
  type NovaSonicStreamClientFactory,
} from "./nova-sonic-stream.js";

export type NovaSonicRenewalTiming = {
  softMs: number;
  hardMs: number;
  checkIntervalMs: number;
  userSilenceMs: number;
  connectionLimitMs: number;
  retryDelayMs: number;
  retireGraceMs: number;
  readyTimeoutMs: number;
  finalTextGraceMs: number;
};

const NOVA_SONIC_DEFAULT_RENEWAL_TIMING: NovaSonicRenewalTiming = {
  softMs: 6 * 60_000,
  hardMs: 7.5 * 60_000,
  checkIntervalMs: 1_000,
  userSilenceMs: 800,
  connectionLimitMs: 8 * 60_000,
  retryDelayMs: 5_000,
  retireGraceMs: 2_000,
  readyTimeoutMs: 3_000,
  finalTextGraceMs: 2_000,
};

const NOVA_SONIC_MAX_RECONNECT_ATTEMPTS = 3;
const NOVA_SONIC_MAX_PENDING_USER_MESSAGES = 32;
const NOVA_SONIC_SPEECH_RMS_THRESHOLD = 0.02;
const NOVA_SONIC_DEFAULT_GREETING = "Greet the user briefly and ask how you can help.";

type BedrockNovaSonicBridgeOptions = RealtimeVoiceBridgeCreateRequest & {
  sonic: BedrockNovaSonicConfig;
  streams: NovaSonicStreamClientFactory;
  timing?: Partial<NovaSonicRenewalTiming>;
  now?: () => number;
  logger?: Pick<PluginLogger, "warn">;
};

type NovaSonicContent = { type?: string; role?: string; stage?: "FINAL" | "SPECULATIVE" };

type NovaSonicTextBlock = { contentId: string; text: string };

type NovaSonicGeneration = {
  id: number;
  stream: NovaSonicStream;
  promptName: string;
  audioContentName: string;
  startedAt: number;
  audioOpen: boolean;
  retired: boolean;
  contents: Map<string, NovaSonicContent>;
  toolUses: Map<string, { toolUseId: string; toolName: string; content: string }>;
  pendingToolUseIds: Set<string>;
  responseOpen: boolean;
  responseInterrupted: boolean;
  suppressOutput: boolean;
  assistantTurnStarted: boolean;
  assistantSpeculative: NovaSonicTextBlock[];
  assistantFinal: NovaSonicTextBlock[];
  assistantDeltaEmitted: boolean;
  finalTextTimer: ReturnType<typeof setTimeout> | undefined;
};

type NovaSonicToolOwner = {
  generation: NovaSonicGeneration;
  name: string;
  /** User speech transcribed after the call started. */
  userUpdates: string[];
  /** Started by this bridge, so Sonic has no matching tool use to answer. */
  recovered?: boolean;
};

type NovaSonicPendingAcknowledgement = {
  generation: NovaSonicGeneration;
  timer: ReturnType<typeof setTimeout>;
};

function appendTextBlock(blocks: NovaSonicTextBlock[], contentId: string, text: string): void {
  const last = blocks.at(-1);
  if (last && last.contentId === contentId) {
    last.text = `${last.text} ${text.trim()}`;
    return;
  }
  blocks.push({ contentId, text: text.trim() });
}

export class BedrockNovaSonicVoiceBridge implements RealtimeVoiceBridge {
  readonly outputAudioMode = "response" as const;
  readonly announcesResponseStart = false;
  readonly supportsToolResultContinuation = false;
  readonly supportsToolResultSuppression = false;
  readonly handlesInputAudioBargeIn = true;

  readonly sessionId = randomUUID();
  private readonly timing: NovaSonicRenewalTiming;
  private readonly now: () => number;
  private readonly history: NovaSonicHistoryMessage[] = [];
  private readonly toolOwners = new Map<string, NovaSonicToolOwner>();
  private readonly completedToolUseIds = new Set<string>();
  private readonly pendingAudio = createRealtimeVoiceAudioQueue("reject-newest");
  private readonly pendingUserMessages: string[] = [];
  private readonly acknowledgements = new Map<string, NovaSonicPendingAcknowledgement>();
  private readonly timeZone: string;
  private activitySeq = 0;
  private lastAssistantAudioSeq = 0;
  private lastUserTurnSeq = 0;
  private userRequest: string[] = [];
  private userRequestAnswered = false;
  private userRequestHasTool = false;
  private resampler = createStreamingPcmResampler(24_000, NOVA_SONIC_INPUT_SAMPLE_RATE_HZ);
  private active: NovaSonicGeneration | undefined;
  private draining: NovaSonicGeneration | undefined;
  private connectPromise: Promise<void> | undefined;
  private connected = false;
  private closed = false;
  private renewing = false;
  private nextRenewalAttemptAt = 0;
  private reconnectAttempts = 0;
  private generationSeq = 0;
  private lastSpeechAt = Number.NEGATIVE_INFINITY;
  private renewalTimer: ReturnType<typeof setInterval> | undefined;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: BedrockNovaSonicBridgeOptions) {
    this.timing = { ...NOVA_SONIC_DEFAULT_RENEWAL_TIMING, ...options.timing };
    this.now = options.now ?? Date.now;
    this.timeZone = resolveNovaSonicTimeZone(options.cfg);
  }

  connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("Amazon Nova Sonic realtime voice bridge is closed"));
    }
    this.connectPromise ??= this.openInitialGeneration();
    return this.connectPromise;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.active !== undefined;
  }

  sendAudio(audio: Buffer): void {
    if (this.closed) {
      return;
    }
    if (!this.isConnected()) {
      this.pendingAudio.enqueue(audio);
      return;
    }
    const pcm = this.resampler.process(audio);
    this.forwardInputPcm(pcm);
  }

  setMediaTimestamp(_ts: number): void {}

  acknowledgeMark(_markName?: string): void {}

  sendUserMessage(text: string): void {
    const normalized = text.trim();
    if (this.closed || !normalized) {
      return;
    }
    if (!this.isConnected()) {
      if (this.pendingUserMessages.length >= NOVA_SONIC_MAX_PENDING_USER_MESSAGES) {
        this.options.onError?.(
          new Error("Amazon Nova Sonic pending user message queue overflow during connect"),
        );
        return;
      }
      this.pendingUserMessages.push(normalized);
      return;
    }
    this.sendUserText(normalized);
  }

  triggerGreeting(instructions?: string): void {
    this.sendUserMessage(instructions?.trim() || NOVA_SONIC_DEFAULT_GREETING);
  }

  handleBargeIn(options?: RealtimeVoiceBargeInOptions): void {
    const generations = [this.draining, this.active].filter(
      (generation): generation is NovaSonicGeneration => generation !== undefined,
    );
    const playing = generations.filter((generation) => generation.responseOpen);
    this.cancelAcknowledgements("barge-in");
    if (playing.length === 0) {
      if (options?.audioPlaybackActive === true || options?.force === true) {
        this.options.onClearAudio("barge-in");
        this.options.onResponseDone?.({ status: "cancelled" });
      }
      return;
    }
    this.options.onClearAudio("barge-in");
    for (const generation of playing) {
      generation.suppressOutput = true;
      this.endResponse(generation, "cancelled");
    }
    if (this.draining && !this.draining.responseOpen) {
      this.maybeRetireDraining();
    }
  }

  submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): void {
    if (this.closed || options?.willContinue === true) {
      return;
    }
    const owner = this.toolOwners.get(callId);
    if (!owner) {
      if (this.completedToolUseIds.has(callId)) {
        return;
      }
      const error = new Error(`Amazon Nova Sonic tool result has no matching tool call: ${callId}`);
      this.options.onError?.(error);
      throw error;
    }
    const baseShaped =
      owner.name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
        ? shapeNovaSonicConsultResult(result)
        : undefined;
    const shaped = baseShaped
      ? withNovaSonicUserUpdate(baseShaped, owner.userUpdates.join(" "))
      : owner.name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
        ? undefined
        : shapeNovaSonicControlResult(result);
    let content: string;
    try {
      content = shaped ? JSON.stringify(shaped) : serializeNovaSonicToolResult(result);
    } catch (error) {
      this.options.onError?.(error as Error);
      throw error;
    }
    this.cancelAcknowledgement(callId, "result");
    this.toolOwners.delete(callId);
    this.rememberCompletedToolUse(callId);
    const { generation } = owner;
    generation.pendingToolUseIds.delete(callId);
    if (!generation.retired && !owner.recovered) {
      this.send(
        generation,
        ...buildNovaSonicToolResult({
          promptName: generation.promptName,
          contentName: randomUUID(),
          toolUseId: callId,
          content,
        }),
      );
      if (generation === this.draining) {
        this.maybeRetireDraining();
      }
      return;
    }
    const lateText = buildNovaSonicLateResultText(shaped, content);
    if (lateText) {
      this.sendUserText(lateText, { internal: true });
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    const hadConnection = this.connectPromise !== undefined;
    this.closed = true;
    this.connected = false;
    this.clearTimers();
    this.cancelAcknowledgements("closed");
    for (const generation of [this.draining, this.active]) {
      if (generation) {
        this.retire(generation);
      }
    }
    this.active = undefined;
    this.draining = undefined;
    this.pendingAudio.clear();
    this.pendingUserMessages.length = 0;
    this.toolOwners.clear();
    const timer = setTimeout(() => this.options.streams.destroy(), this.timing.retireGraceMs);
    timer.unref?.();
    if (hadConnection) {
      this.options.onClose?.("completed");
    }
  }

  private async openInitialGeneration(): Promise<void> {
    let generation: NovaSonicGeneration;
    try {
      generation = await this.openGeneration([]);
    } catch (error) {
      this.closed = true;
      this.options.streams.destroy();
      throw this.logFailure("connect", error);
    }
    if (this.closed) {
      this.retire(generation);
      return;
    }
    this.active = generation;
    this.connected = true;
    this.startRenewalTimer();
    for (const chunk of this.pendingAudio.drain()) {
      this.forwardInputPcm(this.resampler.process(chunk));
    }
    for (const message of this.pendingUserMessages.splice(0)) {
      this.sendUserText(message);
    }
    this.options.onReady?.();
  }

  private buildSystemPrompt(): string {
    return buildNovaSonicSystemPrompt({
      instructions: this.options.instructions,
      tools: this.options.tools,
      sonic: this.options.sonic,
      now: new Date(this.now()),
      timeZone: this.timeZone,
    });
  }

  private async openGeneration(
    history: readonly NovaSonicHistoryMessage[],
  ): Promise<NovaSonicGeneration> {
    const promptName = randomUUID();
    const audioContentName = randomUUID();
    const initialEvents: NovaSonicInputEvent[] = [
      buildNovaSonicSessionStart(this.options.sonic),
      buildNovaSonicPromptStart({
        promptName,
        config: this.options.sonic,
        tools: this.options.tools,
      }),
      ...buildNovaSonicTextContent({
        promptName,
        contentName: randomUUID(),
        role: "SYSTEM",
        interactive: false,
        text: this.buildSystemPrompt(),
      }),
      ...history.flatMap((message) =>
        buildNovaSonicTextContent({
          promptName,
          contentName: randomUUID(),
          role: message.role,
          interactive: false,
          text: message.text,
        }),
      ),
      buildNovaSonicAudioContentStart({ promptName, contentName: audioContentName }),
    ];
    const stream = await this.options.streams.open({
      modelId: this.options.sonic.model,
      initialEvents,
    });
    try {
      await this.waitForStreamReady(stream);
    } catch (error) {
      stream.abort();
      throw error;
    }
    this.generationSeq += 1;
    const generation: NovaSonicGeneration = {
      id: this.generationSeq,
      stream,
      promptName,
      audioContentName,
      startedAt: this.now(),
      audioOpen: true,
      retired: false,
      contents: new Map(),
      toolUses: new Map(),
      pendingToolUseIds: new Set(),
      responseOpen: false,
      responseInterrupted: false,
      suppressOutput: false,
      assistantTurnStarted: false,
      assistantSpeculative: [],
      assistantFinal: [],
      assistantDeltaEmitted: false,
      finalTextTimer: undefined,
    };
    this.options.onEvent?.({
      direction: "client",
      type: "session.created",
      detail: `generation=${generation.id} history=${history.length}`,
    });
    void this.consume(generation);
    return generation;
  }

  private async waitForStreamReady(stream: NovaSonicStream): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.timing.readyTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([stream.ready, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async consume(generation: NovaSonicGeneration): Promise<void> {
    let failure: unknown;
    try {
      for await (const event of generation.stream.events) {
        if (generation.retired || this.closed) {
          continue;
        }
        try {
          this.handleEvent(generation, event);
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } catch (error) {
      failure = error;
    }
    this.handleGenerationEnded(generation, failure);
  }

  private handleGenerationEnded(generation: NovaSonicGeneration, failure: unknown): void {
    if (this.closed || generation.retired) {
      return;
    }
    if (generation.responseOpen) {
      this.endResponse(generation, "completed");
    }
    this.retire(generation);
    if (generation === this.draining) {
      this.draining = undefined;
      return;
    }
    if (generation !== this.active) {
      return;
    }
    const error = this.logFailure(
      `generation ${generation.id} stream`,
      failure ?? new Error("stream ended unexpectedly"),
    );
    this.options.onEvent?.({
      direction: "client",
      type: "session.reconnect.scheduled",
      detail: `reason=${error.name}`,
    });
    void this.reconnect(error);
  }

  private async reconnect(cause: Error): Promise<void> {
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > NOVA_SONIC_MAX_RECONNECT_ATTEMPTS) {
      this.fail(cause);
      return;
    }
    try {
      await this.renew("reconnect", { force: true });
    } catch (error) {
      if (this.closed) {
        return;
      }
      this.options.onError?.(this.logFailure("reconnect", error));
      await this.reconnect(cause);
    }
  }

  private fail(error: Error): void {
    if (this.closed) {
      return;
    }
    this.options.onError?.(error);
    this.closed = true;
    this.connected = false;
    this.clearTimers();
    for (const generation of [this.draining, this.active]) {
      if (generation) {
        this.retire(generation);
      }
    }
    this.active = undefined;
    this.draining = undefined;
    this.options.streams.destroy();
    this.options.onClose?.("error");
  }

  private handleEvent(generation: NovaSonicGeneration, event: NovaSonicOutputEvent): void {
    if (event.contentStart) {
      const content = event.contentStart;
      const contentId = content.contentId ?? "";
      const stage = readNovaSonicGenerationStage(content.additionalModelFields);
      generation.contents.set(contentId, {
        type: content.type,
        role: content.role,
        ...(stage ? { stage } : {}),
      });
      if (
        content.role === "ASSISTANT" &&
        (content.type === "AUDIO" || stage === "SPECULATIVE") &&
        generation.finalTextTimer
      ) {
        this.finishTurn(generation);
      }
      if (content.type === "AUDIO" && content.role === "ASSISTANT") {
        generation.assistantTurnStarted = true;
        if (!generation.responseOpen) {
          generation.responseInterrupted = false;
        }
      }
      return;
    }
    if (event.textOutput) {
      this.handleTextOutput(generation, event.textOutput);
      return;
    }
    if (event.audioOutput) {
      this.handleAudioOutput(generation, event.audioOutput.content);
      return;
    }
    if (event.toolUse) {
      const toolUse = event.toolUse;
      if (toolUse.toolUseId) {
        generation.toolUses.set(toolUse.contentId ?? toolUse.toolUseId, {
          toolUseId: toolUse.toolUseId,
          toolName: toolUse.toolName ?? "",
          content: toolUse.content ?? "{}",
        });
      }
      return;
    }
    if (event.contentEnd) {
      this.handleContentEnd(generation, event.contentEnd);
      return;
    }
    if (event.completionEnd) {
      this.options.onEvent?.({
        direction: "server",
        type: "completionEnd",
        detail: event.completionEnd.stopReason,
      });
      if (generation.responseOpen || generation.suppressOutput) {
        this.finishTurn(generation);
      }
    }
  }

  private handleTextOutput(
    generation: NovaSonicGeneration,
    output: NonNullable<NovaSonicOutputEvent["textOutput"]>,
  ): void {
    const text = output.content ?? "";
    if (isNovaSonicInterruptionText(text)) {
      this.handleServerInterruption(generation);
      return;
    }
    const content = generation.contents.get(output.contentId ?? "");
    const role = content?.role ?? output.role;
    if (!text.trim()) {
      return;
    }
    if (role === "USER") {
      this.lastUserTurnSeq = ++this.activitySeq;
      this.cancelAcknowledgements("user-spoke");
      if (generation === this.active) {
        this.cancelDrainingResponse();
      }
      if (generation.responseOpen || generation.finalTextTimer) {
        this.finishTurn(generation);
      }
      appendNovaSonicHistory(this.history, "USER", text);
      this.trackUserRequest(text.trim());
      this.options.onTranscript?.("user", text.trim(), true);
      return;
    }
    if (role !== "ASSISTANT") {
      return;
    }
    const contentId = output.contentId ?? "";
    if (content?.stage === "SPECULATIVE") {
      generation.assistantTurnStarted = true;
      appendTextBlock(generation.assistantSpeculative, contentId, text);
      if (!generation.suppressOutput) {
        const delta = generation.assistantDeltaEmitted ? ` ${text.trim()}` : text.trim();
        generation.assistantDeltaEmitted = true;
        this.options.onTranscript?.("assistant", delta, false);
      }
      return;
    }
    if (generation.assistantTurnStarted) {
      appendTextBlock(generation.assistantFinal, contentId, text);
    }
  }

  private handleAudioOutput(generation: NovaSonicGeneration, base64: string | undefined): void {
    if (!base64 || generation.suppressOutput || generation.responseInterrupted) {
      return;
    }
    const canonical = canonicalizeBase64(base64);
    if (!canonical) {
      throw new Error("Amazon Nova Sonic returned malformed base64 audio data");
    }
    if (generation === this.active) {
      this.cancelDrainingResponse();
    }
    generation.responseOpen = true;
    this.lastAssistantAudioSeq = ++this.activitySeq;
    this.cancelAcknowledgements("model-spoke");
    this.options.onAudio(Buffer.from(canonical, "base64"));
  }

  private handleContentEnd(
    generation: NovaSonicGeneration,
    end: NonNullable<NovaSonicOutputEvent["contentEnd"]>,
  ): void {
    const contentId = end.contentId ?? "";
    const content = generation.contents.get(contentId);
    generation.contents.delete(contentId);
    const type = end.type ?? content?.type;
    if (type === "TOOL") {
      const toolUse = generation.toolUses.get(contentId);
      generation.toolUses.delete(contentId);
      if (toolUse) {
        this.emitToolCall(generation, toolUse);
      }
      return;
    }
    if (end.stopReason === "INTERRUPTED") {
      this.handleServerInterruption(generation);
      return;
    }
    if (type === "AUDIO" && end.stopReason === "END_TURN") {
      this.settleAssistantTurn(generation);
    } else if (type === "TEXT" && generation.finalTextTimer) {
      this.settleAssistantTurn(generation);
    }
  }

  private settleAssistantTurn(generation: NovaSonicGeneration): void {
    const { assistantFinal, assistantSpeculative } = generation;
    const finalTextComplete =
      assistantFinal.length >= assistantSpeculative.length &&
      (assistantFinal.length > 0 || generation.responseInterrupted);
    if (!generation.responseOpen || generation.suppressOutput || finalTextComplete) {
      this.finishTurn(generation);
      return;
    }
    if (!generation.finalTextTimer) {
      generation.finalTextTimer = setTimeout(() => {
        generation.finalTextTimer = undefined;
        if (!generation.retired && !this.closed) {
          this.finishTurn(generation);
        }
      }, this.timing.finalTextGraceMs);
      generation.finalTextTimer.unref?.();
    }
  }

  private finishTurn(generation: NovaSonicGeneration): void {
    if (generation.suppressOutput) {
      generation.suppressOutput = false;
      this.resetAssistantTurn(generation);
    } else if (generation.responseOpen) {
      this.endResponse(generation, generation.responseInterrupted ? "cancelled" : "completed");
    } else {
      this.resetAssistantTurn(generation);
    }
    if (generation === this.draining) {
      this.maybeRetireDraining();
    } else if (generation === this.active) {
      this.checkRenewal();
    }
  }

  private handleServerInterruption(generation: NovaSonicGeneration): void {
    if (generation.responseInterrupted) {
      return;
    }
    generation.responseInterrupted = true;
    this.options.onEvent?.({ direction: "server", type: "nova_sonic.interrupted" });
    if (generation.suppressOutput) {
      generation.suppressOutput = false;
      this.resetAssistantTurn(generation);
      return;
    }
    this.options.onClearAudio("barge-in");
    if (generation.responseOpen) {
      this.settleAssistantTurn(generation);
    } else {
      this.resetAssistantTurn(generation);
    }
  }

  private endResponse(generation: NovaSonicGeneration, status: "completed" | "cancelled"): void {
    const spoken = generation.assistantFinal.map((block) => block.text);
    if (status === "completed") {
      spoken.push(
        ...generation.assistantSpeculative.slice(spoken.length).map((block) => block.text),
      );
    }
    const transcript = spoken.join(" ").trim();
    generation.responseOpen = false;
    this.resetAssistantTurn(generation);
    if (transcript) {
      appendNovaSonicHistory(this.history, "ASSISTANT", transcript);
      this.options.onTranscript?.("assistant", transcript, true);
    }
    this.options.onResponseDone?.({ status });
    this.userRequestAnswered = true;
    if (status === "completed") {
      this.recoverUnsentRequest(transcript);
    }
  }

  private trackUserRequest(text: string): void {
    if (this.userRequestAnswered) {
      this.userRequest = [];
      this.userRequestAnswered = false;
      this.userRequestHasTool = false;
    }
    this.userRequest.push(text);
    for (const owner of this.toolOwners.values()) {
      owner.userUpdates.push(text);
    }
  }

  /** Sonic sometimes says "I am on it" without calling the tool. Start the request it promised. */
  private recoverUnsentRequest(reply: string): void {
    const generation = this.active;
    const question = this.userRequest.join(" ").trim();
    if (
      this.closed ||
      !generation ||
      !question ||
      !this.options.onToolCall ||
      this.userRequestHasTool ||
      this.toolOwners.size > 0 ||
      !this.options.tools?.some((tool) => tool.name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) ||
      !isNovaSonicBarePromise(reply)
    ) {
      return;
    }
    const callId = `recovered-${randomUUID()}`;
    this.userRequestHasTool = true;
    this.toolOwners.set(callId, {
      generation,
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      userUpdates: [],
      recovered: true,
    });
    this.options.logger?.warn(
      `Amazon Nova Sonic session ${this.sessionId} promised work without a tool call; starting the request`,
    );
    this.options.onEvent?.({
      direction: "client",
      type: "nova_sonic.promise.recovered",
      itemId: callId,
    });
    this.options.onToolCall({
      itemId: callId,
      callId,
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      args: { question },
    });
  }

  private resetAssistantTurn(generation: NovaSonicGeneration): void {
    clearTimeout(generation.finalTextTimer);
    generation.finalTextTimer = undefined;
    generation.assistantTurnStarted = false;
    generation.assistantSpeculative = [];
    generation.assistantFinal = [];
    generation.assistantDeltaEmitted = false;
  }

  private emitToolCall(
    generation: NovaSonicGeneration,
    toolUse: { toolUseId: string; toolName: string; content: string },
  ): void {
    if (this.toolOwners.has(toolUse.toolUseId) || this.completedToolUseIds.has(toolUse.toolUseId)) {
      return;
    }
    let args: unknown;
    try {
      args = JSON.parse(toolUse.content || "{}");
    } catch {
      args = undefined;
    }
    if (!args || typeof args !== "object" || Array.isArray(args) || !this.options.onToolCall) {
      this.rememberCompletedToolUse(toolUse.toolUseId);
      this.options.onEvent?.({
        direction: "server",
        type: "tool_call.arguments.rejected",
        itemId: toolUse.toolUseId,
        detail: this.options.onToolCall ? "reason=invalid-json" : "reason=no-tool-handler",
      });
      this.send(
        generation,
        ...buildNovaSonicToolResult({
          promptName: generation.promptName,
          contentName: randomUUID(),
          toolUseId: toolUse.toolUseId,
          content: NOVA_SONIC_INVALID_TOOL_CALL_RESULT,
        }),
      );
      return;
    }
    generation.pendingToolUseIds.add(toolUse.toolUseId);
    this.toolOwners.set(toolUse.toolUseId, {
      generation,
      name: toolUse.toolName,
      userUpdates: [],
    });
    this.userRequestHasTool = true;
    if (toolUse.toolName === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      this.scheduleAcknowledgement(generation, toolUse.toolUseId);
    }
    this.options.onToolCall({
      itemId: toolUse.toolUseId,
      callId: toolUse.toolUseId,
      name: toolUse.toolName,
      args,
    });
  }

  private scheduleAcknowledgement(generation: NovaSonicGeneration, callId: string): void {
    const delayMs = this.options.sonic.acknowledgeAfterMs;
    if (delayMs <= 0 || generation !== this.active) {
      return;
    }
    if (this.lastAssistantAudioSeq > this.lastUserTurnSeq) {
      this.reportAcknowledgement(callId, "skipped", "model-spoke");
      return;
    }
    const timer = setTimeout(() => this.acknowledge(callId), delayMs);
    timer.unref?.();
    this.acknowledgements.set(callId, { generation, timer });
  }

  private acknowledge(callId: string): void {
    const pending = this.acknowledgements.get(callId);
    if (!pending) {
      return;
    }
    this.acknowledgements.delete(callId);
    const modelSpeaking = [this.active, this.draining].some(
      (candidate) => candidate?.responseOpen || candidate?.assistantTurnStarted,
    );
    const reason =
      pending.generation !== this.active
        ? "renewed"
        : modelSpeaking
          ? "model-spoke"
          : this.now() - this.lastSpeechAt < this.timing.userSilenceMs
            ? "user-spoke"
            : undefined;
    if (reason) {
      this.reportAcknowledgement(callId, "skipped", reason);
      return;
    }
    this.sendUserText(NOVA_SONIC_ACKNOWLEDGE_TEXT, { internal: true });
    this.reportAcknowledgement(callId, "sent");
  }

  private cancelAcknowledgement(callId: string, reason: string): void {
    const pending = this.acknowledgements.get(callId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.acknowledgements.delete(callId);
    this.reportAcknowledgement(callId, "skipped", reason);
  }

  private cancelAcknowledgements(reason: string, generation?: NovaSonicGeneration): void {
    for (const [callId, pending] of this.acknowledgements) {
      if (!generation || pending.generation === generation) {
        this.cancelAcknowledgement(callId, reason);
      }
    }
  }

  private reportAcknowledgement(callId: string, outcome: "sent" | "skipped", reason?: string) {
    this.options.onEvent?.({
      direction: "client",
      type: `nova_sonic.acknowledgement.${outcome}`,
      itemId: callId,
      ...(reason ? { detail: `reason=${reason}` } : {}),
    });
  }

  private rememberCompletedToolUse(toolUseId: string): void {
    this.completedToolUseIds.add(toolUseId);
    if (this.completedToolUseIds.size > 1_024) {
      const oldest = this.completedToolUseIds.values().next().value;
      if (oldest !== undefined) {
        this.completedToolUseIds.delete(oldest);
      }
    }
  }

  private forwardInputPcm(pcm: Buffer): void {
    const generation = this.active;
    if (!generation || generation.retired || pcm.byteLength === 0) {
      return;
    }
    if (measurePcm16Rms(pcm) >= NOVA_SONIC_SPEECH_RMS_THRESHOLD) {
      this.lastSpeechAt = this.now();
      this.cancelAcknowledgements("user-spoke");
    }
    for (const frame of frameNovaSonicInputAudio(pcm)) {
      this.send(
        generation,
        buildNovaSonicAudioInput({
          promptName: generation.promptName,
          contentName: generation.audioContentName,
          pcm16k: frame,
        }),
      );
    }
  }

  private sendUserText(text: string, options: { internal?: boolean } = {}): void {
    const generation = this.active;
    if (!generation || generation.retired) {
      return;
    }
    if (!options.internal) {
      appendNovaSonicHistory(this.history, "USER", text);
      this.lastUserTurnSeq = ++this.activitySeq;
      // Host-supplied text replaces the last spoken request, so a reply to it can't restart that one.
      this.userRequest = [];
    }
    this.send(
      generation,
      ...buildNovaSonicTextContent({
        promptName: generation.promptName,
        contentName: randomUUID(),
        role: "USER",
        interactive: true,
        text,
      }),
    );
  }

  private send(generation: NovaSonicGeneration, ...events: NovaSonicInputEvent[]): void {
    if (generation.retired) {
      return;
    }
    for (const event of events) {
      generation.stream.send(event);
    }
  }

  private startRenewalTimer(): void {
    this.renewalTimer = setInterval(() => this.checkRenewal(), this.timing.checkIntervalMs);
    this.renewalTimer.unref?.();
  }

  private clearTimers(): void {
    clearInterval(this.renewalTimer);
    clearTimeout(this.drainTimer);
    this.renewalTimer = undefined;
    this.drainTimer = undefined;
  }

  private isAtTurnBoundary(generation: NovaSonicGeneration): boolean {
    return (
      !generation.responseOpen &&
      !generation.suppressOutput &&
      generation.pendingToolUseIds.size === 0 &&
      this.now() - this.lastSpeechAt >= this.timing.userSilenceMs
    );
  }

  private checkRenewal(): void {
    const generation = this.active;
    if (!generation || this.closed || this.renewing || this.draining) {
      return;
    }
    const now = this.now();
    if (now < this.nextRenewalAttemptAt) {
      return;
    }
    const age = now - generation.startedAt;
    if (age >= this.timing.hardMs) {
      void this.renewSafely("time-limit");
    } else if (age >= this.timing.softMs && this.isAtTurnBoundary(generation)) {
      void this.renewSafely("turn-boundary");
    }
  }

  private async renewSafely(reason: string): Promise<void> {
    try {
      await this.renew(reason);
    } catch (error) {
      if (this.closed) {
        return;
      }
      this.nextRenewalAttemptAt = this.now() + this.timing.retryDelayMs;
      this.options.onEvent?.({
        direction: "client",
        type: "session.renewal.failed",
        detail: `reason=${reason}`,
      });
      this.options.onError?.(this.logFailure(`renewal (${reason})`, error));
    }
  }

  private logFailure(phase: string, error: unknown): NovaSonicError {
    const normalized = toNovaSonicError(error);
    const requestId = normalized.requestId ? ` requestId=${normalized.requestId}` : "";
    this.options.logger?.warn(
      `Amazon Nova Sonic session ${this.sessionId} ${phase} failed: ${normalized.message}${requestId}`,
    );
    return normalized;
  }

  private async renew(reason: string, options: { force?: boolean } = {}): Promise<void> {
    if (this.closed || (this.renewing && !options.force)) {
      return;
    }
    this.renewing = true;
    this.options.onEvent?.({
      direction: "client",
      type: "session.renewal.started",
      detail: `reason=${reason}`,
    });
    let next: NovaSonicGeneration;
    try {
      next = await this.openGeneration(selectNovaSonicReplayHistory(this.history));
    } finally {
      this.renewing = false;
    }
    if (this.closed) {
      this.retire(next);
      return;
    }
    this.reconnectAttempts = 0;
    const previous = this.active;
    this.active = next;
    if (this.draining) {
      this.retire(this.draining);
      this.draining = undefined;
    }
    if (previous && !previous.retired) {
      this.send(
        previous,
        buildNovaSonicContentEnd({
          promptName: previous.promptName,
          contentName: previous.audioContentName,
        }),
      );
      previous.audioOpen = false;
      if (previous.responseOpen || previous.pendingToolUseIds.size > 0) {
        this.draining = previous;
        const deadline = Math.max(
          previous.startedAt + this.timing.connectionLimitMs - this.timing.retireGraceMs,
          this.now() + this.timing.retireGraceMs,
        );
        clearTimeout(this.drainTimer);
        this.drainTimer = setTimeout(() => this.forceRetireDraining(), deadline - this.now());
        this.drainTimer.unref?.();
      } else {
        this.retire(previous);
      }
    }
    for (const message of this.pendingUserMessages.splice(0)) {
      this.sendUserText(message);
    }
    this.options.onEvent?.({
      direction: "client",
      type: "session.renewal.ready",
      detail: `reason=${reason} draining=${this.draining ? "true" : "false"}`,
    });
  }

  private cancelDrainingResponse(): void {
    const draining = this.draining;
    if (!draining?.responseOpen) {
      return;
    }
    this.options.onClearAudio("barge-in");
    draining.suppressOutput = true;
    this.endResponse(draining, "cancelled");
    this.maybeRetireDraining();
  }

  private maybeRetireDraining(): void {
    const draining = this.draining;
    if (!draining || draining.responseOpen || draining.pendingToolUseIds.size > 0) {
      return;
    }
    this.retire(draining);
    this.draining = undefined;
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
  }

  private forceRetireDraining(): void {
    const draining = this.draining;
    this.drainTimer = undefined;
    if (!draining) {
      return;
    }
    if (draining.responseOpen) {
      this.endResponse(draining, "completed");
    }
    this.retire(draining);
    this.draining = undefined;
  }

  private retire(generation: NovaSonicGeneration): void {
    if (generation.retired) {
      return;
    }
    this.cancelAcknowledgements("renewed", generation);
    const events: NovaSonicInputEvent[] = [];
    if (generation.audioOpen) {
      events.push(
        buildNovaSonicContentEnd({
          promptName: generation.promptName,
          contentName: generation.audioContentName,
        }),
      );
    }
    events.push(buildNovaSonicPromptEnd(generation.promptName), buildNovaSonicSessionEnd());
    this.send(generation, ...events);
    clearTimeout(generation.finalTextTimer);
    generation.finalTextTimer = undefined;
    generation.retired = true;
    generation.audioOpen = false;
    generation.stream.end();
    const timer = setTimeout(() => generation.stream.abort(), this.timing.retireGraceMs);
    timer.unref?.();
  }
}
