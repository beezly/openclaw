# OpenClaw Amazon Bedrock Provider

Official OpenClaw provider plugin for Amazon Bedrock. It adds Bedrock model discovery, text generation, embeddings, and guardrail-aware provider routing for agents that use AWS-hosted models.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/amazon-bedrock-provider
```

Configure AWS credentials and region through your normal OpenClaw credential/profile setup, then select Bedrock models with the `amazon-bedrock/...` provider prefix.

## Realtime voice (Nova Sonic)

The plugin also registers Amazon Nova Sonic as a realtime voice provider for Talk mode. Nova Sonic speaks and listens over Bedrock's bidirectional stream and consults your OpenClaw agent for substantive requests. It uses the same region as Bedrock text models.

Nova Sonic needs IAM credentials signed with SigV4. Bedrock API keys (`AWS_BEARER_TOKEN_BEDROCK`) are rejected for bidirectional streaming, so OpenClaw always signs Nova Sonic with SigV4 and never sends the API key on it. Text models keep using the API key. Set `realtimeVoice.awsProfile` to give Nova Sonic its own AWS shared-config profile, for example one that uses `credential_process` for IAM Roles Anywhere. Without it, Nova Sonic uses the default AWS credential chain.

```json5
{
  talk: {
    realtime: {
      provider: "amazon-bedrock",
      transport: "gateway-relay",
      brain: "agent-consult",
      consultRouting: "provider-direct",
    },
  },
  plugins: {
    entries: {
      "amazon-bedrock": {
        config: {
          realtimeVoice: {
            model: "amazon.nova-2-5-sonic",
            voice: "matthew",
            consultPolicy: "auto",
            awsProfile: "bedrock-sonic",
          },
        },
      },
    },
  },
}
```

The IAM identity needs `bedrock:InvokeModel` on the Nova Sonic foundation-model ARNs, for example `arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-2-5-sonic`. Bidirectional streaming has no separate IAM action.

See [Amazon Bedrock](https://docs.openclaw.ai/providers/bedrock) for every option, the supported voices, credentials, and how OpenClaw renews Nova Sonic's 8-minute streams.
