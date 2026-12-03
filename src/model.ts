import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  AzureFoundry,
  AZURE_FOUNDRY_ESTIMATE_NOTE,
  AZURE_FOUNDRY_SETUP,
  AZURE_FOUNDRY_USD_PER_MTOK,
  resolveAzureFoundryAuth,
  resolveAzureFoundryEndpoint,
  validateDeploymentName,
} from "./azure-foundry.ts";
import { Jev, API_KEY_VARS, API_KEY_SETUP, DEFAULT_MODEL, USD_PER_MTOK, fromEnv, type JevOptions, type AskClient } from "./jev.ts";
import { OpenRouter, OPENROUTER_MODELS, OPENROUTER_JEV, OPENROUTER_ENDPOINT, OPENROUTER_KEY_SETUP, type OpenRouterModel } from "./openrouter.ts";

const AZURE_FOUNDRY_PREFIX = "azure-foundry:";
const OPENROUTER_ESTIMATE_NOTE = "Jev token estimator before provider splitting; repeated state can add input. Live cost uses usage.cost.";

export interface ModelSpec {
  provider: "jev" | "openrouter" | "azure-foundry";
  model: string;
  implicitOpenRouter: boolean;
  inputUsdPerMillion: number;
  keyAvailable: boolean;
  setup: string;
  estimateNote?: string;
}

const hasProviderPrefix = (model: string | null | undefined): boolean =>
  Boolean(model?.startsWith("openrouter:") || model?.startsWith(AZURE_FOUNDRY_PREFIX));

export function modelSpec(requested: string | null = null, baseUrl: string | null = null): ModelSpec {
  const model = requested ?? process.env.JEV_LINT_MODEL ?? DEFAULT_MODEL;
  if (model.startsWith(AZURE_FOUNDRY_PREFIX)) {
    const deployment = validateDeploymentName(model.slice(AZURE_FOUNDRY_PREFIX.length));
    if (baseUrl) throw new Error("--base-url cannot override the Azure Foundry endpoint; set AZURE_FOUNDRY_ENDPOINT");
    const endpoint = resolveAzureFoundryEndpoint();
    return {
      provider: "azure-foundry",
      model: deployment,
      implicitOpenRouter: false,
      inputUsdPerMillion: AZURE_FOUNDRY_USD_PER_MTOK,
      keyAvailable: Boolean(endpoint && resolveAzureFoundryAuth()),
      setup: AZURE_FOUNDRY_SETUP,
      estimateNote: AZURE_FOUNDRY_ESTIMATE_NOTE,
    };
  }
  const routerKey = fromEnv(["OPENROUTER_API_KEY"]);
  const id = model.startsWith("openrouter:") ? model.slice("openrouter:".length)
    : model === DEFAULT_MODEL && routerKey ? OPENROUTER_JEV : null;
  if (id === null) return { provider: "jev", model, implicitOpenRouter: false, inputUsdPerMillion: USD_PER_MTOK, keyAvailable: !!fromEnv(API_KEY_VARS), setup: API_KEY_SETUP };
  if (!Object.hasOwn(OPENROUTER_MODELS, id)) throw new Error(`unknown OpenRouter decisions model: ${id}`);
  if (baseUrl && baseUrl.replace(/\/+$/, "") !== OPENROUTER_ENDPOINT) throw new Error("--base-url cannot override the OpenRouter endpoint");
  return {
    provider: "openrouter",
    model: id,
    implicitOpenRouter: !model.startsWith("openrouter:"),
    inputUsdPerMillion: OPENROUTER_MODELS[id as OpenRouterModel].inputUsdPerMillion,
    keyAvailable: !!routerKey,
    setup: OPENROUTER_KEY_SETUP,
    estimateNote: OPENROUTER_ESTIMATE_NOTE,
  };
}
/** The model id a client created for `requested` reports as its `model`: what recorded answers are keyed on. */
export function answeringModel(requested: string | null = null, baseUrl: string | null = null): string {
  return modelSpec(requested, baseUrl).model;
}
export function createModelClient(options: JevOptions = {}): AskClient {
  const requested = options.model ?? process.env.JEV_LINT_MODEL ?? DEFAULT_MODEL;
  // An explicit direct-client credential must never follow an ambient provider setting.
  if (options.apiKey != null && !hasProviderPrefix(options.model)) {
    return new Jev({ ...options, model: hasProviderPrefix(requested) ? DEFAULT_MODEL : requested });
  }
  const spec = modelSpec(requested, options.baseUrl);
  if (spec.provider === "jev") return new Jev({ ...options, model: spec.model });
  const { model: _model, baseUrl: _baseUrl, ...rest } = options;
  if (spec.provider === "azure-foundry") return new AzureFoundry({ ...rest, model: spec.model });
  return new OpenRouter({ ...rest, model: spec.model as OpenRouterModel });
}
/** Keep all existing Jev cache locations; alternate providers use a separate model-scoped path. */
export function modelCachePath(path: string | null, model: string | null = null): string | null {
  const spec = modelSpec(model);
  if (!path || spec.provider === "jev") return path;
  const extension = extname(path);
  const stem = extension ? path.slice(0, -extension.length) : path;
  if (spec.provider === "azure-foundry") {
    const endpoint = resolveAzureFoundryEndpoint() ?? "azure-foundry:unconfigured";
    const suffix = createHash("sha256").update(`azure-foundry-v1\0${endpoint}\0${spec.model}`).digest("hex").slice(0, 12);
    return `${stem}.azure-foundry-${suffix}${extension}`;
  }
  const suffix = createHash("sha256").update(`native-v1\0${OPENROUTER_ENDPOINT}\0${spec.model}`).digest("hex").slice(0, 12);
  return `${stem}.openrouter-${suffix}${extension}`;
}
