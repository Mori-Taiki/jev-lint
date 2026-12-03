import { strict as assert } from "node:assert";
import {
  AzureFoundry,
  AZURE_FOUNDRY_USD_PER_MTOK,
  normalizeAzureFoundryEndpoint,
} from "../src/azure-foundry.ts";
import { JevError } from "../src/jev.ts";
import { readAnswer, readChoice } from "../src/questions.ts";
import { test, testAsync } from "./harness.ts";
import type { Question } from "../src/types.ts";

const ENDPOINT = "https://contoso.services.ai.azure.com";
const EXPECTED_URL = `${ENDPOINT}/providers/microsoft/v1/systemone`;

const questions = {
  n: { type: "noul", instructions: { ask: "The name contradicts the body." }, criteria: { true: "Contradiction.", false: "Consistent." } },
  c: { type: "choice", instructions: { ask: "Choose a starter." }, criteria: { enable: "Enable.", defer: "Defer." } },
  s: { type: "score", instructions: { ask: "Count." }, criteria: ["None.", "One.", "Two."] },
} satisfies Record<string, Question>;

function response(model = "microsoft-decision-1.1", inputTokens = 100) {
  return {
    model,
    answers: {
      n: { type: "noul", noul: 0.92 },
      c: { type: "choice", choice: "enable", confidence: 0.98, probabilities: { enable: 0.99, defer: 0.01 } },
      s: { type: "score", score: 1.85, confidence: 0.8, probabilities: { "0": 0.05, "1": 0.1, "2": 0.85 } },
    },
    usage: { input_tokens: inputTokens, output_tokens: 3 },
  };
}

test("azure-foundry: endpoint normalization trims Foundry suffixes and blocks untrusted hosts", () => {
  assert.equal(normalizeAzureFoundryEndpoint("https://contoso.services.ai.azure.com/"), EXPECTED_URL);
  assert.equal(normalizeAzureFoundryEndpoint(`${ENDPOINT}/providers/microsoft/v1/systemone/`), EXPECTED_URL);
  assert.equal(normalizeAzureFoundryEndpoint(`${ENDPOINT}/api/projects/my-proj/openai/v1`), EXPECTED_URL);
  assert.equal(normalizeAzureFoundryEndpoint("https://contoso.cognitiveservices.azure.com/models"), "https://contoso.cognitiveservices.azure.com/providers/microsoft/v1/systemone");
  assert.equal(normalizeAzureFoundryEndpoint("http://127.0.0.1:8787"), "http://127.0.0.1:8787/providers/microsoft/v1/systemone");

  for (const bad of [
    "",
    "not-a-url",
    "http://contoso.services.ai.azure.com",
    "https://evil.example.com",
    "https://evilazure.com",
    "https://user:pass@contoso.services.ai.azure.com",
    "https://contoso.services.ai.azure.com?api-version=2025-01-01",
    "https://contoso.services.ai.azure.com#frag",
  ]) {
    assert.throws(() => normalizeAzureFoundryEndpoint(bad));
  }
});

await testAsync("azure-foundry: api-key auth sends api-key header, preserves typed questions, accounts for input tokens, and enforces USD budget", async () => {
  const state = { source: "function pure() { write(); }" };
  const client = new AzureFoundry({
    model: "decision-1.1",
    endpoint: ENDPOINT,
    apiKey: "foundry-key-fixture",
    retries: 0,
    fetch: async (url, init) => {
      assert.equal(url, EXPECTED_URL);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("api-key"), "foundry-key-fixture");
      assert.equal(headers.get("authorization"), null);
      assert.deepEqual(JSON.parse(String(init?.body)), { model: "decision-1.1", state, questions });
      return Response.json(response("microsoft-decision-1.1", 1000));
    },
  });
  assert.equal(client.endpointIdentity, EXPECTED_URL);
  const result = await client.askSplitting(state, questions);
  assert.equal(client.model, "decision-1.1");
  assert.equal(client.servedModel, "microsoft-decision-1.1");
  assert.equal(readAnswer(result.answers, "n", "noul")?.value, 0.92);
  assert.equal(readChoice(result.answers, "c", ["enable", "defer"])?.choice, "enable");
  assert.equal(readAnswer(result.answers, "s", "score")?.value, 1.85);
  assert.equal(client.spent.inputTokens, 1000);
  assert.equal(client.spent.usd, (1000 / 1_000_000) * AZURE_FOUNDRY_USD_PER_MTOK);

  const budgeted = new AzureFoundry({
    model: "decision-1.1",
    endpoint: ENDPOINT,
    apiKey: "foundry-key-fixture",
    budget: { maxUsd: 0.000001 },
    fetch: async () => { throw new Error("must not send"); },
  });
  await assert.rejects(() => budgeted.askSplitting(state, questions), /budget/);
});

await testAsync("azure-foundry: Entra ID bearer token sends Authorization header without api-key and takes precedence over env api-key", async () => {
  const saved = {
    AZURE_FOUNDRY_ENDPOINT: process.env.AZURE_FOUNDRY_ENDPOINT,
    AZURE_FOUNDRY_API_KEY: process.env.AZURE_FOUNDRY_API_KEY,
    AZURE_FOUNDRY_ENTRA_TOKEN: process.env.AZURE_FOUNDRY_ENTRA_TOKEN,
  };
  try {
    process.env.AZURE_FOUNDRY_ENDPOINT = ENDPOINT;
    process.env.AZURE_FOUNDRY_API_KEY = "lower-priority-key";
    process.env.AZURE_FOUNDRY_ENTRA_TOKEN = "entra-token-fixture";
    const client = new AzureFoundry({
      model: "decision-1.1",
      retries: 0,
      fetch: async (url, init) => {
        assert.equal(url, EXPECTED_URL);
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("authorization"), "Bearer entra-token-fixture");
        assert.equal(headers.get("api-key"), null);
        return Response.json(response());
      },
    });
    await client.askSplitting({ source: "x" }, { n: questions.n });
    assert.equal(client.spent.calls, 1);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

await testAsync("azure-foundry: missing credentials or endpoint never send requests and never inherit other providers' keys", async () => {
  const saved = {
    TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    AZURE_FOUNDRY_API_KEY: process.env.AZURE_FOUNDRY_API_KEY,
    AZURE_FOUNDRY_ENTRA_TOKEN: process.env.AZURE_FOUNDRY_ENTRA_TOKEN,
    AZURE_FOUNDRY_ENDPOINT: process.env.AZURE_FOUNDRY_ENDPOINT,
  };
  try {
    for (const key of Object.keys(saved)) delete process.env[key];
    process.env.TYPESAFE_API_KEY = "typesafe-fixture";
    process.env.OPENROUTER_API_KEY = "openrouter-fixture";

    const noKey = new AzureFoundry({ model: "decision-1.1", endpoint: ENDPOINT, fetch: async () => { throw new Error("must not send"); } });
    assert.deepEqual((await noKey.askSplitting({}, {})).answers, {});
    await assert.rejects(() => noKey.askSplitting({}, questions), (err: unknown) => err instanceof JevError && err.kind === "auth" && /AZURE_FOUNDRY/.test(err.message));

    const noEndpoint = new AzureFoundry({ model: "decision-1.1", apiKey: "foundry-key", fetch: async () => { throw new Error("must not send"); } });
    await assert.rejects(() => noEndpoint.askSplitting({}, questions), (err: unknown) => err instanceof JevError && err.kind === "auth");

    assert.throws(() => new AzureFoundry({ model: "decision-1.1", endpoint: ENDPOINT, apiKey: "k", bearerToken: "t" }), /not both/);
    assert.throws(() => new AzureFoundry({ model: "bad name", endpoint: ENDPOINT, apiKey: "k" }), /deployment name/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

await testAsync("azure-foundry: malformed replies cannot become successful decisions", async () => {
  const original = response();
  for (const value of [
    null,
    { ...original, model: 123 },
    { ...original, answers: [] },
    { ...original, usage: null },
    { ...original, usage: {} },
    { ...original, usage: { input_tokens: -1 } },
    { ...original, usage: { input_tokens: 10, output_tokens: "bad" } },
  ]) {
    const client = new AzureFoundry({
      model: "decision-1.1",
      endpoint: ENDPOINT,
      apiKey: "fixture",
      retries: 0,
      fetch: async () => Response.json(value),
    });
    await assert.rejects(() => client.askSplitting({}, questions), /invalid/);
  }
  const invalidJson = new AzureFoundry({
    model: "decision-1.1",
    endpoint: ENDPOINT,
    apiKey: "fixture",
    retries: 0,
    fetch: async () => new Response("not-json", { status: 200 }),
  });
  await assert.rejects(() => invalidJson.askSplitting({}, questions), /invalid JSON/);
});

await testAsync("azure-foundry: splits oversized question batches, refuses oversized state, and splits on HTTP 413 (1.1) and 422 (1.0) context errors", async () => {
  const oversized = new AzureFoundry({
    model: "decision-1.1",
    endpoint: ENDPOINT,
    apiKey: "fixture",
    fetch: async () => { throw new Error("must not send"); },
  });
  await assert.rejects(() => oversized.askSplitting({ source: "x".repeat(120_000) }, { n: questions.n }), /context guard/);
  assert.equal(oversized.spent.calls, 0);

  const sizes: number[] = [];
  const all = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`q${i}`, questions.n]));
  const client = new AzureFoundry({
    model: "decision-1.1",
    endpoint: ENDPOINT,
    apiKey: "fixture",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const keys = Object.keys(body.questions);
      sizes.push(keys.length);
      return Response.json({
        model: "microsoft-decision-1.1",
        answers: Object.fromEntries(keys.map((k) => [k, { type: "noul", noul: 0.2 }])),
        usage: { input_tokens: 50, output_tokens: 1 },
      });
    },
  });
  const result = await client.askSplitting({ source: "x" }, all);
  assert.deepEqual(Object.keys(result.answers!), Object.keys(all));
  assert.deepEqual(sizes, [35, 35]);

  for (const [status, errorBody] of [
    [413, JSON.stringify({ error: "question_context_limit", detail: "question_context_limit" })],
    [422, JSON.stringify({ detail: "invalid model request: Question prompt exceeds the 32768-token context limit including the decision token" })],
  ] as const) {
    let calls = 0;
    const splitter = new AzureFoundry({
      model: "decision-1.1",
      endpoint: ENDPOINT,
      apiKey: "fixture",
      retries: 0,
      fetch: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(String(init?.body));
        const keys = Object.keys(body.questions);
        if (keys.length > 1) return new Response(errorBody, { status });
        return Response.json({
          model: "microsoft-decision-1.1",
          answers: { [keys[0]!]: { type: "noul", noul: 0.4 } },
          usage: { input_tokens: 20, output_tokens: 1 },
        });
      },
    });
    const splitRes = await splitter.askSplitting({ source: "x" }, { a: questions.n, b: questions.n });
    assert.deepEqual(Object.keys(splitRes.answers!).sort(), ["a", "b"]);
    assert.equal(calls, 3);
    assert.equal(splitter.spent.splits, 1);
  }

  const badDeployment = new AzureFoundry({
    model: "missing-deployment",
    endpoint: ENDPOINT,
    apiKey: "fixture",
    retries: 0,
    fetch: async () => new Response(JSON.stringify({ detail: "unsupported deployment" }), { status: 422 }),
  });
  await assert.rejects(
    () => badDeployment.askSplitting({ source: "x" }, { a: questions.n, b: questions.n }),
    (err: unknown) => err instanceof JevError && err.kind === "other" && err.status === 422,
  );
});
