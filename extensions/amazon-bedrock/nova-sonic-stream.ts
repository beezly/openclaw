import type {
  BedrockRuntimeClient,
  BedrockRuntimeClientConfig,
  InvokeModelWithBidirectionalStreamInput,
  InvokeModelWithBidirectionalStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import type { BedrockNovaSonicRuntimeTarget } from "./nova-sonic-config.js";
import type { NovaSonicInputEvent, NovaSonicOutputEvent } from "./nova-sonic-protocol.js";

const NOVA_SONIC_HTTP2_TIMEOUT_MS = 300_000;

export type NovaSonicStream = {
  ready: Promise<void>;
  send(event: NovaSonicInputEvent): void;
  end(): void;
  abort(): void;
  events: AsyncIterable<NovaSonicOutputEvent>;
};

type NovaSonicStreamOpener = (params: {
  modelId: string;
  initialEvents: readonly NovaSonicInputEvent[];
}) => Promise<NovaSonicStream>;

export type NovaSonicStreamClientFactory = {
  open: NovaSonicStreamOpener;
  destroy(): void;
};

class NovaSonicInputQueue implements AsyncIterable<InvokeModelWithBidirectionalStreamInput> {
  private readonly encoder = new TextEncoder();
  private readonly items: Uint8Array[] = [];
  private waiter: (() => void) | undefined;
  private ended = false;

  push(event: NovaSonicInputEvent): void {
    if (this.ended) {
      return;
    }
    this.items.push(this.encoder.encode(JSON.stringify(event)));
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<InvokeModelWithBidirectionalStreamInput> {
    while (true) {
      const bytes = this.items.shift();
      if (bytes) {
        yield { chunk: { bytes } };
        continue;
      }
      if (this.ended) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

const NOVA_SONIC_ERROR_MESSAGE_MAX_CHARS = 500;
const NOVA_SONIC_ERROR_STATUS: Record<string, number> = {
  ValidationException: 400,
  CredentialsProviderError: 401,
  TokenProviderError: 401,
  AccessDeniedException: 403,
  ResourceNotFoundException: 404,
  ModelTimeoutException: 408,
  ModelStreamErrorException: 424,
  ModelErrorException: 424,
  ModelNotReadyException: 429,
  ThrottlingException: 429,
  ServiceQuotaExceededException: 429,
  InternalServerException: 500,
  ServiceUnavailableException: 503,
};

export class NovaSonicError extends Error {
  readonly status?: number;
  readonly requestId?: string;

  constructor(
    name: string,
    message: string,
    options: { status?: number; requestId?: string; cause?: unknown } = {},
  ) {
    super(name === "Error" ? `Nova Sonic: ${message}` : `Nova Sonic: ${name}: ${message}`, {
      cause: options.cause,
    });
    this.name = name;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.requestId) {
      this.requestId = options.requestId;
    }
  }
}

export function toNovaSonicError(error: unknown): NovaSonicError {
  if (error instanceof NovaSonicError) {
    return error;
  }
  const record = (typeof error === "object" && error !== null ? error : {}) as {
    name?: unknown;
    message?: unknown;
    $metadata?: { httpStatusCode?: unknown; requestId?: unknown };
  };
  const name =
    typeof record.name === "string" && record.name && record.name !== "Error"
      ? record.name
      : "Error";
  const rawMessage =
    typeof record.message === "string" && record.message.trim()
      ? record.message.trim()
      : typeof error === "string" && error.trim()
        ? error.trim()
        : "stream request failed";
  const message =
    rawMessage.length > NOVA_SONIC_ERROR_MESSAGE_MAX_CHARS
      ? `${rawMessage.slice(0, NOVA_SONIC_ERROR_MESSAGE_MAX_CHARS)}…`
      : rawMessage;
  const status = record.$metadata?.httpStatusCode ?? NOVA_SONIC_ERROR_STATUS[name];
  const requestId = record.$metadata?.requestId;
  return new NovaSonicError(name, message, {
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof requestId === "string" ? { requestId } : {}),
    cause: error,
  });
}

function describeNovaSonicStreamError(
  part: InvokeModelWithBidirectionalStreamOutput,
): NovaSonicError | undefined {
  const entries: Array<[string, { message?: string } | undefined]> = [
    ["ValidationException", part.validationException],
    ["ThrottlingException", part.throttlingException],
    ["ModelStreamErrorException", part.modelStreamErrorException],
    ["ModelTimeoutException", part.modelTimeoutException],
    ["InternalServerException", part.internalServerException],
    ["ServiceUnavailableException", part.serviceUnavailableException],
  ];
  for (const [name, value] of entries) {
    if (value) {
      return new NovaSonicError(name, value.message?.trim() || "stream error", {
        status: NOVA_SONIC_ERROR_STATUS[name],
      });
    }
  }
  return undefined;
}

export async function* decodeNovaSonicOutput(
  body: AsyncIterable<InvokeModelWithBidirectionalStreamOutput>,
): AsyncGenerator<NovaSonicOutputEvent> {
  const decoder = new TextDecoder();
  for await (const part of body) {
    const error = describeNovaSonicStreamError(part);
    if (error) {
      throw error;
    }
    const bytes = part.chunk?.bytes;
    if (!bytes) {
      continue;
    }
    const parsed = JSON.parse(decoder.decode(bytes)) as { event?: NovaSonicOutputEvent };
    if (parsed.event) {
      yield parsed.event;
    }
  }
}

export async function resolveBedrockNovaSonicClientConfig(
  target: BedrockNovaSonicRuntimeTarget,
  modelId: string,
): Promise<BedrockRuntimeClientConfig> {
  const { resolveBedrockRuntimeClientConfig } = await import("./bedrock-client.js");
  const { token: _bearer, ...shared } = resolveBedrockRuntimeClientConfig({
    modelId,
    baseUrl: target.baseUrl,
    options: {
      region: target.region,
      ...(target.awsProfile ? { profile: target.awsProfile } : {}),
    },
  });
  return {
    ...shared,
    authSchemePreference: ["sigv4"],
    maxAttempts: 1,
  };
}

export function createBedrockNovaSonicStreamClientFactory(
  target: BedrockNovaSonicRuntimeTarget,
): NovaSonicStreamClientFactory {
  let client: Promise<BedrockRuntimeClient> | undefined;
  let destroyed = false;
  const loadClient = async (modelId: string) => {
    const [{ BedrockRuntimeClient }, { NodeHttp2Handler }, config] = await Promise.all([
      import("@aws-sdk/client-bedrock-runtime"),
      import("@smithy/node-http-handler"),
      resolveBedrockNovaSonicClientConfig(target, modelId),
    ]);
    return new BedrockRuntimeClient({
      ...config,
      requestHandler: new NodeHttp2Handler({
        requestTimeout: NOVA_SONIC_HTTP2_TIMEOUT_MS,
        sessionTimeout: NOVA_SONIC_HTTP2_TIMEOUT_MS,
        disableConcurrentStreams: false,
        maxConcurrentStreams: 4,
      }),
    });
  };
  return {
    open: async ({ modelId, initialEvents }) => {
      if (destroyed) {
        throw new Error("Amazon Nova Sonic stream client is closed");
      }
      client ??= loadClient(modelId);
      const runtime = await client;
      const { InvokeModelWithBidirectionalStreamCommand } =
        await import("@aws-sdk/client-bedrock-runtime");
      const input = new NovaSonicInputQueue();
      for (const event of initialEvents) {
        input.push(event);
      }
      const abort = new AbortController();
      const response = runtime
        .send(new InvokeModelWithBidirectionalStreamCommand({ modelId, body: input }), {
          abortSignal: abort.signal,
        })
        .then(
          (output) => {
            if (!output.body) {
              throw new NovaSonicError("EmptyResponse", "Bedrock returned no response stream");
            }
            return output.body;
          },
          (error: unknown) => {
            throw toNovaSonicError(error);
          },
        );
      response.catch(() => input.end());
      return {
        ready: response.then(() => undefined),
        send: (event) => input.push(event),
        end: () => input.end(),
        abort: () => {
          input.end();
          abort.abort();
        },
        events: (async function* () {
          try {
            yield* decodeNovaSonicOutput(await response);
          } catch (error) {
            throw toNovaSonicError(error);
          }
        })(),
      };
    },
    destroy: () => {
      destroyed = true;
      void client?.then((runtime) => runtime.destroy()).catch(() => {});
    },
  };
}
