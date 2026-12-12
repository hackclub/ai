import { describe, expect, test } from "bun:test";

import { type OpenRouterModel, ModelCatalog } from "../../models/catalog";
import { type Fetch, OpenRouterAdapter } from "../../providers/openrouter/adapter";
import { testDatabase } from "../../test/database";
import { decisionsRoutes } from "./decisions";
import {
  billingRecords,
  createTestAccount,
  onlyBillingRecord,
  post,
  testBilling,
} from "./test-harness";

const { sql } = await testDatabase();

const DECISIONS_LISTING: OpenRouterModel[] = [
  {
    id: "typesafe/jev-1.14",
    canonical_slug: "typesafe/jev-1.14-20261014",
    name: "TypeSafe: Jev 1.14",
    pricing: { prompt: "0.000000042", completion: "0" },
  },
  {
    id: "~typesafe/jev-latest",
    canonical_slug: "~typesafe/jev-latest",
    name: "TypeSafe: Jev Latest",
    pricing: { prompt: "0.000000042", completion: "0" },
  },
  {
    id: "cloudflare/clef-flash",
    canonical_slug: "cloudflare/clef-flash-20261001",
    name: "Cloudflare: Clef Flash",
    pricing: { prompt: "0.00000015", completion: "0" },
  },
];

const testCatalog = () =>
  new ModelCatalog({
    baseUrl: "https://openrouter.test/api",
    apiKey: "catalog-key",
    fetch: (async () => Response.json({ data: DECISIONS_LISTING })) as unknown as typeof fetch,
  });

type UpstreamCall = { url: string; body: string; headers: Headers };

/** A fetch that records each call and answers with the next response. */
const sequence = (responses: Array<() => Response>) => {
  const calls: UpstreamCall[] = [];
  let index = 0;
  const fetch: Fetch = async (input, init) => {    calls.push({
      url: String(input),
      body: typeof init?.body === "string" ? init.body : "",
      headers: new Headers(init?.headers),
    });
    const respond = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return respond();
  };
  return { fetch, calls };
};

describe("decisions route", () => {
  const { billing, settlements, settled } = testBilling(sql);

  const appFor = (fetch: Fetch) =>
    decisionsRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      baseUrl: "https://openrouter.test/api",
      adapter: new OpenRouterAdapter({
        baseUrl: "https://openrouter.test/api",
        fetch,
        sleep: async () => {},
      }),
    });

  const call = async (
    label: string,
    body: Record<string, unknown>,
    responses: Array<() => Response>,
  ) => {
    const account = await createTestAccount(sql, `decisions-${label}`);
    const { fetch, calls } = sequence(responses);
    const app = appFor(fetch);
    const response = await app.handle(
      post("/proxy/v1/decisions", body, { authorization: `Bearer ${account.apiKey}` }),
    );
    await response.text();
    // A streamed body settles on a later microtask than text() resolves.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settled();
    return {
      account,
      response,
      calls,
      record: await onlyBillingRecord(sql, account.accountId),
    };
  };

  const successful = (usage: Record<string, unknown>) => () =>
    Response.json({
      id: `gen-dec-${crypto.randomUUID()}`,
      model: "typesafe/jev-1.14-20261014",
      output: "hello",
      usage,
    });

  test("routes a Jev alias to the alpha decisions endpoint and records the served model", async () => {
    const { account, response, calls, record } = await call(
      "ok",
      { model: "jev-latest", state: { door: "d" }, questions: [] },
      [successful({ input_tokens: 100, output_tokens: 10, cost: 0.001 })],
    );

    expect(response.status).toBe(200);
    expect(calls[0]?.url).toBe("https://openrouter.test/api/alpha/decisions");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer or-key");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      model: "~typesafe/jev-latest",
      user: `user_${account.userId}`,
    });
    expect(record.state).toBe("finalized");
    expect(record.actualCostUsd).toBe("0.001000000000");
    expect(record.usageSource).toBe("provider_reported");
    expect(record.event?.endpoint).toBe("decisions");
    expect(record.event?.model).toBe("~typesafe/jev-latest");
    expect(record.event?.outcome).toBe("completed");
  });

  test("canonicalises a prefixed latest alias before dispatch", async () => {
    const { response, calls } = await call(
      "prefixed-latest",
      { model: "typesafe/jev-latest" },
      [successful({ input_tokens: 10, output_tokens: 1, cost: 0.0001 })],
    );

    expect(response.status).toBe(200);
    expect((JSON.parse(calls[0]!.body) as { model: string }).model).toBe(
      "~typesafe/jev-latest",
    );
  });

  test("prices reported tokens from the listing when OpenRouter omits cost", async () => {
    const { response, record } = await call(
      "no-cost",
      { model: "jev-1.14", state: { door: "d" } },
      [successful({ input_tokens: 1_000_000, output_tokens: 0 })],
    );

    expect(response.status).toBe(200);
    expect(record.actualCostUsd).toBe("0.042000000000");
    expect(record.usageSource).toBe("calculated");
  });

  test("redacts asset bytes from the stored request body", async () => {
    const base64 = Buffer.from("hello").toString("base64");
    const { response, record } = await call(
      "redacted",
      {
        model: "jev-1.14",
        state: { door: "d" },
        assets: { d: { type: "image", format: "png", data_base64: base64 } },
      },
      [successful({ input_tokens: 10, output_tokens: 1, cost: 0.0001 })],
    );

    expect(response.status).toBe(200);
    expect(record.event?.request_body).not.toContain(base64);
    const stored = JSON.parse(String(record.event!.request_body)) as {
      assets: { d: { data_base64: string } };
    };
    expect(stored.assets.d.data_base64).toBe("[redacted]");
  });

  test("rejects multipart before reserving or dispatching", async () => {
    const account = await createTestAccount(sql, "decisions-multipart");
    const { fetch, calls } = sequence([successful({ input_tokens: 1, output_tokens: 1 })]);
    const form = new FormData();
    form.append("request", JSON.stringify({ model: "jev-1.14" }));
    form.append("door", new File([new Uint8Array([1, 2, 3])], "door.png", { type: "image/png" }));

    const response = await appFor(fetch).handle(
      new Request("http://gateway.test/proxy/v1/decisions", {
        method: "POST",
        headers: { authorization: `Bearer ${account.apiKey}` },
        body: form,
      }),
    );

    expect(response.status).toBe(415);
    expect(calls).toHaveLength(0);
    expect(await billingRecords(sql, account.accountId)).toEqual([]);
  });

  test("refuses an unlisted model before dispatching", async () => {
    const account = await createTestAccount(sql, "decisions-unknown");
    const { fetch, calls } = sequence([successful({ input_tokens: 1, output_tokens: 1 })]);

    const response = await appFor(fetch).handle(
      post("/proxy/v1/decisions", { model: "made-up/model", state: { door: "d" } }, {
        authorization: `Bearer ${account.apiKey}`,
      }),
    );

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await billingRecords(sql, account.accountId)).toEqual([]);
  });

  test("requires a model", async () => {
    const account = await createTestAccount(sql, "decisions-no-model");
    const { fetch, calls } = sequence([successful({ input_tokens: 1, output_tokens: 1 })]);

    const response = await appFor(fetch).handle(
      post("/proxy/v1/decisions", { state: { door: "d" } }, {
        authorization: `Bearer ${account.apiKey}`,
      }),
    );

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await billingRecords(sql, account.accountId)).toEqual([]);
  });

  test("does not retry a 502 that may already have been accepted upstream", async () => {
    const { response, calls, record } = await call("502", { model: "jev-1.14" }, [
      () => Response.json({ error: "upstream unavailable" }, { status: 502 }),
    ]);

    expect(response.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(record.state).toBe("finalized");
    expect(record.actualCostUsd).toBe("0.000000000000");
    expect(record.event?.outcome).toBe("provider_error");
  });

  test("retries a 429 refusal before the provider accepted the request", async () => {
    const { response, calls, record } = await call("429", { model: "jev-1.14" }, [
      () => Response.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "0" } }),
      successful({ input_tokens: 10, output_tokens: 1, cost: 0.0002 }),
    ]);

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(record.actualCostUsd).toBe("0.000200000000");
  });

  test("charges the hold when a 504 leaves the outcome unknown", async () => {
    const { response, record } = await call("504", { model: "jev-1.14" }, [
      () => Response.json({ error: "gateway timeout" }, { status: 504 }),
    ]);

    expect(response.status).toBe(504);
    expect(record.state).toBe("finalized");
    expect(record.usageSource).toBe("fallback");
    expect(record.actualCostUsd).toBe(record.estimatedCostUsd);
  });

  test("charges the hold when Cloudflare returns 524", async () => {
    const { response, record } = await call("524", { model: "jev-1.14" }, [
      () => Response.json({ error: "origin timeout" }, { status: 524 }),
    ]);

    expect(response.status).toBe(524);
    expect(record.state).toBe("finalized");
    expect(record.usageSource).toBe("fallback");
    expect(record.actualCostUsd).toBe(record.estimatedCostUsd);
  });

  test("serves the decisions listing", async () => {
    const account = await createTestAccount(sql, "decisions-models");
    const { fetch, calls } = sequence([successful({ input_tokens: 1, output_tokens: 1 })]);
    const response = await appFor(fetch).handle(
      new Request("http://gateway.test/proxy/v1/decisions/models", {
        headers: { authorization: `Bearer ${account.apiKey}` },
      }),
    );

    expect(response.status).toBe(200);
    expect((await response.json()) as { data: OpenRouterModel[] }).toEqual({
      data: DECISIONS_LISTING,
    });
    expect(calls).toHaveLength(0);
  });
});
