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

function describeNovaSonicStreamError(
  part: InvokeModelWithBidirectionalStreamOutput,
): Error | undefined {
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
      const error = new Error(`Amazon Nova Sonic ${name}: ${value.message ?? "stream error"}`);
      error.name = name;
      return error;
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
        .then((output) => {
          if (!output.body) {
            throw new Error("Amazon Nova Sonic returned no response stream");
          }
          return output.body;
        });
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
          yield* decodeNovaSonicOutput(await response);
        })(),
      };
    },
    destroy: () => {
      destroyed = true;
      void client?.then((runtime) => runtime.destroy()).catch(() => {});
    },
  };
}
