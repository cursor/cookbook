# x402 paid tool

An agent that is about to call a paid API needs to know the price before it spends anything. This recipe lets a Cursor agent check what a paid web service would charge, and explain that cost, before any money moves.

The live example is `POST https://celo-minipay-gate.intergalacticunlimited.com/scan`. An unpaid request returns HTTP 402 with x402 version 2 payment requirements for Celo mainnet. The recipe does not sign or send a payment.

## Getting Started

Use Node.js 22 or newer.

Install dependencies:

```bash
pnpm install
```

Probe the live endpoint with no API key and no wallet:

```bash
pnpm probe
```

This prints the parsed 402 response, including each accepted option's scheme, network, asset, amount, and payTo.

To have a Cursor SDK agent call the same tool and explain the cost, set a Cursor API key:

```bash
export CURSOR_API_KEY="crsr_..."
```

The example uses `composer-2`; set `CURSOR_MODEL` to run it with another model id.

```bash
pnpm dev
```

`pnpm dev` gives the agent one read-only tool, `inspect_x402_payment`. The tool calls the endpoint, parses the 402 response, and returns structured payment requirements. The agent is asked to explain the cost and not to pay.

Set `X402_ENDPOINT` to point the probe and the tool at another x402 URL that answers an unpaid `POST` with HTTP 402.

## Optional payment

This recipe stops at the unpaid 402 response. A wallet-backed x402 client can complete payment later by reading the same `accepts` list, choosing one option, and sending the request again with a payment signature. Keep the wallet key outside this repository. Do not add a private key to the example.

## Credits

Payment requirements follow [x402](https://x402.org). The example endpoint settles on [Celo](https://celo.org).
