/**
 * Zero-dependency Microsoft Foundry client for Microsoft-Decision-1 and Microsoft-Decision-1.1.
 *
 * Microsoft Foundry serves decision models on the System One contract at
 * `POST <resource-endpoint>/providers/microsoft/v1/systemone`. Unlike TypeSafe
 * Jev, `model` names the user's Foundry deployment while the response reports
 * the underlying model (`microsoft-decision-1` or `microsoft-decision-1.1`),
 * and authentication uses either an Entra ID bearer token or an `api-key` header.
 */
import { estimateTokens } from "./batch.ts";
import { Jev, JevError, Pacer, fromEnv, type JevErrorKind, type JevOptions } from "./jev.ts";
import type { Question, SystemOneResponse } from "./types.ts";

export const AZURE_FOUNDRY_PATH = "/providers/microsoft/v1/systemone";
export const AZURE_FOUNDRY_ENDPOINT_VARS = ["AZURE_FOUNDRY_ENDPOINT"] as const;
export const AZURE_FOUNDRY_API_KEY_VARS = ["AZURE_FOUNDRY_API_KEY"] as const;
export const AZURE_FOUNDRY_TOKEN_VARS = ["AZURE_FOUNDRY_ENTRA_TOKEN"] as const;
export const AZURE_FOUNDRY_DOMAINS = ["azure.com", "azure.us", "azure.cn"] as const;

/** Published Global Standard input price for Microsoft-Decision-1 and 1.1; output is free. */
export const AZURE_FOUNDRY_USD_PER_MTOK = 0.042;
/** Both Microsoft-Decision-1 and 1.1 document a 32,768-token context window. */
export const AZURE_FOUNDRY_CONTEXT_TOKENS = 32_768;
export const AZURE_FOUNDRY_MAX_QUESTIONS = 64;

export const AZURE_FOUNDRY_SETUP =
  "Deploy Microsoft-Decision-1.1 in Microsoft Foundry, then set AZURE_FOUNDRY_ENDPOINT and either AZURE_FOUNDRY_API_KEY or AZURE_FOUNDRY_ENTRA_TOKEN";
export const AZURE_FOUNDRY_ESTIMATE_NOTE =
  "Jev token estimator at the Global Standard rate before 32K context splitting; repeated state can add input.";

export interface AzureFoundryAuth {
  kind: "api-key" | "bearer";
  value: string;
}

export interface AzureFoundryOptions extends Omit<JevOptions, "baseUrl" | "model"> {
  /** Foundry deployment name (sent as `model`). */
  model: string;
  /** Foundry resource endpoint (e.g. `https://<resource>.services.ai.azure.com`). */
  endpoint?: string | null;
  /** Microsoft Entra ID bearer token (`https://cognitiveservices.azure.com/.default`). */
  bearerToken?: string | null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const FOUNDRY_PATH_SUFFIX = /(?:\/providers\/microsoft\/v1\/systemone|\/api\/projects\/[^/]+(?:\/.*)?|\/openai(?:\/v1)?|\/models)\/?$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isAllowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  return AZURE_FOUNDRY_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

export function validateDeploymentName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new JevError("Azure Foundry deployment name must be a non-empty identifier without whitespace");
  }
  return trimmed;
}

/**
 * Normalize a Foundry resource root to its System One inference URL.
 *
 * Restricting hosts to Azure domains (or loopback for local proxies/tests)
 * rejects mistyped or non-Azure URLs before sending an Azure credential.
 */
export function normalizeAzureFoundryEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new JevError("Azure Foundry endpoint must be a non-empty URL");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new JevError(`invalid Azure Foundry endpoint URL: ${trimmed}`);
  }
  if (url.username || url.password) throw new JevError("Azure Foundry endpoint must not embed credentials");
  if (url.search || url.hash) throw new JevError("Azure Foundry endpoint must not include a query string or fragment");
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new JevError("Azure Foundry endpoint must use https (or http on localhost)");
  }
  if (!isAllowedHost(url.hostname)) {
    throw new JevError(`Azure Foundry endpoint host must be under ${AZURE_FOUNDRY_DOMAINS.join(", ")} (got ${url.hostname})`);
  }
  const path = url.pathname.replace(/\/+$/, "").replace(FOUNDRY_PATH_SUFFIX, "").replace(/\/+$/, "");
  return `${url.origin}${path}${AZURE_FOUNDRY_PATH}`;
}

export function resolveAzureFoundryEndpoint(
  endpoint?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = endpoint ?? fromEnv(AZURE_FOUNDRY_ENDPOINT_VARS, env);
  return raw && raw.trim() !== "" ? normalizeAzureFoundryEndpoint(raw) : null;
}

export function resolveAzureFoundryAuth(
  { apiKey, bearerToken }: { apiKey?: string | null; bearerToken?: string | null } = {},
  env: NodeJS.ProcessEnv = process.env,
): AzureFoundryAuth | null {
  if (apiKey != null && bearerToken != null) {
    throw new JevError("supply either apiKey or bearerToken for Azure Foundry, not both");
  }
  if (bearerToken != null) {
    const trimmed = bearerToken.trim();
    return trimmed ? { kind: "bearer", value: trimmed } : null;
  }
  if (apiKey != null) {
    const trimmed = apiKey.trim();
    return trimmed ? { kind: "api-key", value: trimmed } : null;
  }
  const envToken = fromEnv(AZURE_FOUNDRY_TOKEN_VARS, env);
  if (envToken) return { kind: "bearer", value: envToken };
  const envKey = fromEnv(AZURE_FOUNDRY_API_KEY_VARS, env);
  if (envKey) return { kind: "api-key", value: envKey };
  return null;
}

export class AzureFoundry extends Jev {
  private readonly resolvedEndpoint: string | null;

  constructor({
    model,
    endpoint,
    apiKey,
    bearerToken,
    fetch: transport = globalThis.fetch,
    pacer,
    ...options
  }: AzureFoundryOptions) {
    const deployment = validateDeploymentName(model);
    const resolvedEndpoint = resolveAzureFoundryEndpoint(endpoint);
    const auth = resolveAzureFoundryAuth({ apiKey, bearerToken });

    super({
      ...options,
      model: deployment,
      apiKey: auth?.value ?? "",
      // Foundry deployments carry per-deployment capacity limits rather than Jev's bucket.
      pacer: pacer ?? new Pacer(50_000, 65_536),
      fetch: async (_url, init) => {
        if (!resolvedEndpoint || !auth) throw new JevError(AZURE_FOUNDRY_SETUP, { kind: "auth" });
        const headers = new Headers(init?.headers);
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json");
        if (auth.kind === "api-key") {
          headers.delete("authorization");
          headers.set("api-key", auth.value);
        } else {
          headers.delete("api-key");
          headers.set("authorization", `Bearer ${auth.value}`);
        }
        const response = await transport(resolvedEndpoint, { ...init, headers });
        if (!response.ok) return response;
        let value: unknown;
        try { value = await response.json(); }
        catch { throw new JevError("Azure Foundry returned invalid JSON"); }
        if (
          !isRecord(value)
          || typeof value.model !== "string"
          || !isRecord(value.answers)
          || !isRecord(value.usage)
          || !tokenCount(value.usage.input_tokens)
        ) {
          throw new JevError("Azure Foundry returned invalid answers or token usage");
        }
        return Response.json(value, { headers: response.headers });
      },
    });
    this.resolvedEndpoint = resolvedEndpoint;
  }

  override get usd(): number { return (this.inputTokens / 1_000_000) * AZURE_FOUNDRY_USD_PER_MTOK; }
  protected override estimateUsd(tokens: number): number { return (tokens / 1_000_000) * AZURE_FOUNDRY_USD_PER_MTOK; }
  override get endpointIdentity(): string { return this.resolvedEndpoint ?? "azure-foundry:unconfigured"; }

  /**
   * Decision-1 returns HTTP 422 on 32K context overflow, whereas Decision-1.1
   * returns HTTP 413 (`question_context_limit`). Treat both as splittable.
   */
  protected override classifyError(status: number, body: string): JevErrorKind {
    if (status === 413) return "too_big";
    if (status === 422 && /context[_\s-]*limit|max_tokens/i.test(body)) return "too_big";
    return Jev.classify(status, body);
  }

  override async ask(state: unknown, questions: Record<string, Question>): Promise<SystemOneResponse> {
    const names = Object.keys(questions);
    if (names.length === 0) return { answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    if (!this.resolvedEndpoint || !this.apiKey) throw new JevError(AZURE_FOUNDRY_SETUP, { kind: "auth" });
    if (
      names.length > AZURE_FOUNDRY_MAX_QUESTIONS
      || estimateTokens({ model: this.model, state, questions }) > AZURE_FOUNDRY_CONTEXT_TOKENS - 1024
    ) {
      throw new JevError("max_tokens_exceeded: Azure Foundry context guard", { kind: "too_big" });
    }
    return super.ask(state, questions);
  }
}
