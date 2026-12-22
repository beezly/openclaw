import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  BedrockRuntimeClient,
  type BedrockRuntimeClientConfig,
  InvokeModelWithBidirectionalStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import type { HttpRequest } from "@smithy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBedrockRuntimeClientConfig } from "./bedrock-client.js";
import { resolveBedrockNovaSonicClientConfig, toNovaSonicError } from "./nova-sonic-stream.js";

const SONIC_MODEL = "amazon.nova-2-5-sonic";

async function* emptyInput() {}

async function captureSignedRequest(config: BedrockRuntimeClientConfig) {
  const requests: HttpRequest[] = [];
  const client = new BedrockRuntimeClient({
    ...config,
    requestHandler: {
      handle: async (request: HttpRequest) => {
        requests.push(request);
        return {
          response: {
            statusCode: 403,
            headers: {
              "content-type": "application/json",
              "x-amzn-errortype": "AccessDeniedException:http://internal.amazon.com/coral/",
              "x-amzn-requestid": "req-sigv4",
            },
            body: Readable.from([
              Buffer.from(JSON.stringify({ message: "This operation does not support API Keys" })),
            ]),
          },
        };
      },
      updateHttpClientConfig: () => {},
      httpHandlerConfigs: () => ({}),
    },
  });
  const error = await client
    .send(
      new InvokeModelWithBidirectionalStreamCommand({ modelId: SONIC_MODEL, body: emptyInput() }),
    )
    .then(
      () => undefined,
      (failure: unknown) => failure,
    );
  client.destroy();
  expect(requests).toHaveLength(1);
  const headers = Object.entries(requests[0]!.headers);
  const authorization = headers.find(([name]) => name.toLowerCase() === "authorization")?.[1];
  return { authorization: authorization ?? "", error };
}

describe("amazon-bedrock Nova Sonic SigV4 client", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "nova-sonic-sigv4-"));
    vi.stubEnv("AWS_CONFIG_FILE", join(configDir, "config"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(configDir, "credentials"));
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "bedrock-api-key-should-not-be-sent");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAENVIRONMENT");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "env-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "");
    vi.stubEnv("AWS_PROFILE", "");
    vi.stubEnv("AWS_AUTH_SCHEME_PREFERENCE", "");
    vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "");
    vi.stubEnv("AWS_REGION", "");
    vi.stubEnv("AWS_DEFAULT_REGION", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(configDir, { recursive: true, force: true });
  });

  it("signs with the Bedrock API key on the shared text client config", async () => {
    const { authorization } = await captureSignedRequest(
      resolveBedrockRuntimeClientConfig({
        modelId: SONIC_MODEL,
        baseUrl: undefined,
        options: { region: "us-east-1" },
      }),
    );

    expect(authorization).toBe("Bearer bedrock-api-key-should-not-be-sent");
  });

  it("signs with SigV4 from the default chain even when AWS_BEARER_TOKEN_BEDROCK is set", async () => {
    const config = await resolveBedrockNovaSonicClientConfig({ region: "us-east-1" }, SONIC_MODEL);
    const { authorization, error } = await captureSignedRequest(config);

    expect(config.token).toBeUndefined();
    expect(authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAENVIRONMENT\/\d{8}\/us-east-1\/bedrock\/aws4_request, /,
    );
    expect(authorization).not.toContain("bedrock-api-key");
    const surfaced = toNovaSonicError(error);
    expect(surfaced.message).toBe(
      "Nova Sonic: AccessDeniedException: This operation does not support API Keys",
    );
    expect(surfaced).toMatchObject({ status: 403, requestId: "req-sigv4" });
  });

  it("signs with SigV4 credentials from the awsProfile credential_process", async () => {
    const helper = join(configDir, "credential-process.cjs");
    writeFileSync(
      helper,
      `process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: "AKIAPROFILEPROCESS", SecretAccessKey: "profile-secret", SessionToken: "profile-session" }));\n`,
    );
    writeFileSync(
      join(configDir, "config"),
      `[profile bedrock-sonic]\nregion = us-east-1\ncredential_process = "${process.execPath}" "${helper}"\n`,
    );

    const config = await resolveBedrockNovaSonicClientConfig(
      { region: "us-east-1", awsProfile: "bedrock-sonic" },
      SONIC_MODEL,
    );
    const { authorization } = await captureSignedRequest(config);

    expect(config.profile).toBe("bedrock-sonic");
    expect(authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAPROFILEPROCESS\/\d{8}\/us-east-1\/bedrock\/aws4_request, /,
    );
  });
});
