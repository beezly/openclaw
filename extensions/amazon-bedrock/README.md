# OpenClaw Amazon Bedrock Provider

Official OpenClaw provider plugin for Amazon Bedrock. It adds Bedrock model discovery, text generation, embeddings, and guardrail-aware provider routing for agents that use AWS-hosted models.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/amazon-bedrock-provider
```

Configure AWS credentials and region through your normal OpenClaw credential/profile setup, then select Bedrock models with the `amazon-bedrock/...` provider prefix.

## Realtime voice (Nova Sonic)

The plugin also registers Amazon Nova Sonic as a realtime voice provider for Talk mode. Nova Sonic speaks and listens over Bedrock's bidirectional stream and consults your OpenClaw agent for substantive requests. It uses the same AWS credentials and region as Bedrock text models.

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
          },
        },
      },
    },
  },
}
```

See [Amazon Bedrock](https://docs.openclaw.ai/providers/bedrock) for every option, the supported voices, and how OpenClaw renews Nova Sonic's 8-minute streams.
