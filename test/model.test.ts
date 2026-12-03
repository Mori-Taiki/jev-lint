import { strict as assert } from "node:assert";
import { AzureFoundry } from "../src/azure-foundry.ts";
import { createModelClient, modelSpec, modelCachePath } from "../src/model.ts";
import { OpenRouter } from "../src/openrouter.ts";
import { test } from "./harness.ts";

test("model: an explicit native prefix selects OpenRouter while the Jev default is preserved", () => {
  const selected = "openrouter:perplexity/pplx-decider-v1.3:free";
  assert.equal(modelSpec(selected).provider, "openrouter");
  assert.equal(modelSpec(selected).model, "perplexity/pplx-decider-v1.3:free");
  assert.equal(modelSpec(selected).inputUsdPerMillion, 0);
  assert.match(String(modelSpec(selected).estimateNote), /usage\.cost/);
  assert.ok(createModelClient({ model: selected, apiKey: "fixture" }) instanceof OpenRouter);
  assert.equal(modelSpec("jev-1.14.0").provider, "jev");
});

test("model: azure-foundry prefix selects AzureFoundry, isolates caches per deployment and endpoint, and rejects --base-url", () => {
  const previous = process.env.AZURE_FOUNDRY_ENDPOINT;
  const endpointA = "https://alpha.services.ai.azure.com";
  const endpointB = "https://beta.services.ai.azure.com";
  try {
    process.env.AZURE_FOUNDRY_ENDPOINT = endpointA;
    const spec = modelSpec("azure-foundry:decision-1.1");
    assert.equal(spec.provider, "azure-foundry");
    assert.equal(spec.model, "decision-1.1");
    assert.equal(spec.inputUsdPerMillion, 0.042);
    assert.ok(createModelClient({ model: "azure-foundry:decision-1.1", apiKey: "fixture" }) instanceof AzureFoundry);

    const cacheA1 = modelCachePath("cache.json", "azure-foundry:decision-1.1");
    const cacheA2 = modelCachePath("cache.json", "azure-foundry:decision-1");
    process.env.AZURE_FOUNDRY_ENDPOINT = endpointB;
    const cacheB1 = modelCachePath("cache.json", "azure-foundry:decision-1.1");
    assert.notEqual(cacheA1, "cache.json");
    assert.notEqual(cacheA1, cacheA2);
    assert.notEqual(cacheA1, cacheB1);
    assert.notEqual(cacheA1, modelCachePath("cache.json", "openrouter:liquid/d1.2-ultra"));
    assert.equal(modelCachePath(null, "azure-foundry:decision-1.1"), null);

    assert.throws(() => modelSpec("azure-foundry:"), /deployment name/i);
    assert.throws(() => createModelClient({ model: "azure-foundry:decision-1.1", baseUrl: endpointA, apiKey: "fixture" }), /base.url|endpoint/i);
    process.env.AZURE_FOUNDRY_ENDPOINT = "https://evil.example.com";
    assert.throws(() => modelSpec("azure-foundry:decision-1.1"), /azure\.com/i);
  } finally {
    if (previous === undefined) delete process.env.AZURE_FOUNDRY_ENDPOINT; else process.env.AZURE_FOUNDRY_ENDPOINT = previous;
  }
});

test("model: native caches cannot read Jev verdicts or another model's cache", () => {
  const a = modelCachePath("cache.json", "openrouter:liquid/d1.2-ultra");
  assert.notEqual(a, "cache.json");
  assert.notEqual(a, modelCachePath("cache.json", "openrouter:perplexity/pplx-decider-v1.3:free"));
  assert.equal(modelCachePath("cache.json", "jev-1.14.0"), "cache.json");
  assert.equal(modelCachePath(null, "openrouter:liquid/d1.2-ultra"), null);
});

test("model: invalid native IDs and endpoint overrides fail before requests", () => {
  assert.throws(() => modelSpec("openrouter:unknown/model"), /unknown.*model/i);
  assert.throws(() => createModelClient({ model: "openrouter:liquid/d1.2-ultra", baseUrl: "https://example.com", apiKey: "fixture" }), /base.url|endpoint/i);
});

test("model: ambient router settings cannot redirect an explicitly supplied direct API key", () => {
  const previous = process.env.JEV_LINT_MODEL, routerKey = process.env.OPENROUTER_API_KEY;
  try {
    process.env.JEV_LINT_MODEL = "openrouter:typesafe/jev-1.14";
    process.env.OPENROUTER_API_KEY = "router-fixture";
    assert.ok(!(createModelClient({ apiKey: "direct-fixture" }) instanceof OpenRouter));
    assert.ok(createModelClient({ model: "openrouter:typesafe/jev-1.14", apiKey: "router-fixture" }) instanceof OpenRouter);
    process.env.JEV_LINT_MODEL = "azure-foundry:decision-1.1";
    assert.ok(!(createModelClient({ apiKey: "direct-fixture" }) instanceof AzureFoundry));
  } finally {
    if (previous === undefined) delete process.env.JEV_LINT_MODEL; else process.env.JEV_LINT_MODEL = previous;
    if (routerKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = routerKey;
  }
});
