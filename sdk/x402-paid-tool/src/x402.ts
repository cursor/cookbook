export const DEFAULT_ENDPOINT =
  "https://celo-minipay-gate.intergalacticunlimited.com/scan";

const CELO_MAINNET = "eip155:42220";

/** USDC, USDT, and USAT on Celo mainnet use 6 decimals. */
const CELO_STABLECOIN_DECIMALS = 6;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_ACCEPTS = 20;
const MAX_ECHO_CHARS = 512;

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type PaymentAccept = {
  scheme: string;
  network: string;
  networkName: string;
  asset: string;
  assetName: string | null;
  amount: string;
  amountDisplay: string | null;
  payTo: string;
  maxTimeoutSeconds: number | null;
};

export type PaymentRequirements = {
  status: number;
  paid: false;
  endpoint: string;
  method: "POST";
  x402Version: number | null;
  error: string | null;
  resource: {
    url: string | null;
    description: string | null;
    mimeType: string | null;
  };
  accepts: PaymentAccept[];
  source: "body" | "payment-required-header";
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isControlOrBidi(code: number): boolean {
  if (code <= 0x1f) return true;
  if (code >= 0x7f && code <= 0x9f) return true;
  if (code === 0x200e || code === 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return false;
}

function cleanEcho(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === undefined || isControlOrBidi(code)) continue;
    cleaned += char;
  }
  if (cleaned.length > MAX_ECHO_CHARS) {
    return cleaned.slice(0, MAX_ECHO_CHARS);
  }
  return cleaned;
}

function cleanEchoOrNull(value: string | null): string | null {
  if (value === null) return null;
  const cleaned = cleanEcho(value);
  return cleaned.length > 0 ? cleaned : null;
}

function networkName(network: string): string {
  if (network === CELO_MAINNET) return "Celo mainnet";
  return network;
}

function formatUnits(amount: string, decimals: number): string | null {
  if (!/^\d+$/.test(amount)) return null;
  const padded = amount.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals).replace(/^0+(?=\d)/, "");
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : whole;
}

function parseAccept(value: unknown): PaymentAccept | null {
  const row = asRecord(value);
  if (!row) return null;
  const scheme = asString(row.scheme);
  const network = asString(row.network);
  const asset = asString(row.asset);
  const amount = asString(row.amount);
  const payTo = asString(row.payTo);
  if (!scheme || !network || !asset || !amount || !payTo) return null;
  if (!/^\d+$/.test(amount)) return null;
  if (amount.length > MAX_ECHO_CHARS) return null;

  const extra = asRecord(row.extra);
  const assetName = extra ? asString(extra.name) : null;
  const knownCeloStablecoin =
    network === CELO_MAINNET &&
    (assetName === "USDC" ||
      assetName === "Tether USD" ||
      assetName === "Tether America USD");

  const cleanScheme = cleanEcho(scheme);
  const cleanNetwork = cleanEcho(network);
  const cleanAsset = cleanEcho(asset);
  const cleanPayTo = cleanEcho(payTo);
  if (!cleanScheme || !cleanNetwork || !cleanAsset || !cleanPayTo) return null;

  return {
    scheme: cleanScheme,
    network: cleanNetwork,
    networkName: cleanEcho(networkName(network)),
    asset: cleanAsset,
    assetName: cleanEchoOrNull(assetName),
    amount,
    amountDisplay: knownCeloStablecoin
      ? formatUnits(amount, CELO_STABLECOIN_DECIMALS)
      : null,
    payTo: cleanPayTo,
    maxTimeoutSeconds: asNumber(row.maxTimeoutSeconds),
  };
}

function decodePaymentRequiredHeader(header: string | null): unknown {
  if (!header) return null;
  try {
    const json = Buffer.from(header, "base64").toString("utf8");
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

function requirementsFromPayload(
  payload: unknown,
  status: number,
  endpoint: string,
  source: PaymentRequirements["source"],
): PaymentRequirements | null {
  const body = asRecord(payload);
  if (!body || !Array.isArray(body.accepts)) return null;
  const accepts = body.accepts
    .slice(0, MAX_ACCEPTS)
    .map(parseAccept)
    .filter((item): item is PaymentAccept => item !== null);
  if (accepts.length === 0) return null;

  const resource = asRecord(body.resource);
  return {
    status,
    paid: false,
    endpoint: cleanEcho(endpoint),
    method: "POST",
    x402Version: asNumber(body.x402Version),
    error: cleanEchoOrNull(asString(body.error)),
    resource: {
      url: resource ? cleanEchoOrNull(asString(resource.url)) : null,
      description: resource
        ? cleanEchoOrNull(asString(resource.description))
        : null,
      mimeType: resource ? cleanEchoOrNull(asString(resource.mimeType)) : null,
    },
    accepts,
    source,
  };
}

export function assertAllowedEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("X402 endpoint is not a valid URL");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOCAL_HTTP_HOSTS.has(url.hostname)) return url;
  throw new Error(
    "X402 endpoint must use https, or http only for localhost, 127.0.0.1, or ::1",
  );
}

async function readBodyLimited(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("HTTP response body exceeded 64 KiB");
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be cancelled or aborted.
    }
    throw error;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

function isRedirect(response: Response): boolean {
  if (response.redirected) return true;
  if (response.type === "opaqueredirect") return true;
  return response.status >= 300 && response.status < 400;
}

export async function probePaymentRequirements(
  endpoint = process.env.X402_ENDPOINT ?? DEFAULT_ENDPOINT,
): Promise<PaymentRequirements> {
  const url = assertAllowedEndpoint(endpoint);
  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({}),
  });

  if (isRedirect(response)) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancel failures on a redirect response.
    }
    throw new Error(
      `Endpoint returned HTTP ${response.status} redirect; redirects are not followed`,
    );
  }

  const text = await readBodyLimited(response);
  let bodyJson: unknown = null;
  try {
    bodyJson = JSON.parse(text) as unknown;
  } catch {
    bodyJson = null;
  }

  if (response.status !== 402) {
    throw new Error(
      `Expected HTTP 402 from ${url.href}, got HTTP ${response.status}`,
    );
  }

  const fromBody = requirementsFromPayload(
    bodyJson,
    response.status,
    url.href,
    "body",
  );
  if (fromBody) return fromBody;

  const fromHeader = requirementsFromPayload(
    decodePaymentRequiredHeader(response.headers.get("payment-required")),
    response.status,
    url.href,
    "payment-required-header",
  );
  if (fromHeader) return fromHeader;

  throw new Error("HTTP 402 response did not include x402 payment requirements");
}
