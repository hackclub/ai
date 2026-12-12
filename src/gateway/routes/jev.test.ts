import { describe, expect, test } from "bun:test";

import { type OpenRouterModel, ModelCatalog } from "../../models/catalog";
import { testDatabase } from "../../test/database";
import { jevRoutes } from "./jev";
import { billingRecords, createTestAccount, fakeFetch, onlyBillingRecord, post, testBilling } from "./test-harness";

const { sql } = await testDatabase();

const DECISIONS_LISTING: OpenRouterModel[] = [
  {
    id: "typesafe/jev-1.14",
    canonical_slug: "typesafe/jev-1.14-20261014",
    name: "TypeSafe: Jev 1.14",
    description: "Newest Jev",
    pricing: { prompt: "0.000000042", completion: "0" },
  },
  {
    id: "~typesafe/jev-latest",
    canonical_slug: "~typesafe/jev-latest",
    name: "TypeSafe: Jev Latest",
    description: "Jev alias",
    pricing: { prompt: "0.000000042", completion: "0" },
  },
  {
    id: "typesafe/jev-1.13",
    canonical_slug: "typesafe/jev-1.13-20260917",
    name: "TypeSafe: Jev 1.13",
    description: "Previous Jev",
    pricing: { prompt: "0.000000042", completion: "0" },
  },
  {
    id: "cloudflare/clef-flash",
    canonical_slug: "cloudflare/clef-flash-20261001",
    name: "Cloudflare: Clef Flash",
    description: "Not a Jev model",
    pricing: { prompt: "0.00000015", completion: "0" },
  },
];

const testCatalog = () =>
  new ModelCatalog({
    baseUrl: "https://openrouter.test/api",
    apiKey: "catalog-key",
    fetch: (async () => Response.json({ data: DECISIONS_LISTING })) as unknown as typeof fetch,
  });

describe("jev route", () => {
  const { billing, settlements, settled } = testBilling(sql);

  const call = async (label: string, upstream: () => Response, model?: string, headers: Record<string, string> = {}) => {
    const account = await createTestAccount(sql, `jev-${label}`);
    const { fetch, upstream: sent } = fakeFetch(upstream);
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch,
    });
    const response = await app.handle(
      post("/proxy/v1/jev/systemone", { input: "hi", ...(model ? { model } : {}) }, {
        authorization: `Bearer ${account.apiKey}`,
        ...headers,
      }),
    );
    await response.text();
    await settled();
    return { account, response, sent, record: await onlyBillingRecord(sql, account.accountId) };
  };

  test("a successful response records the versioned model it reports", async () => {
    const { account, response, sent, record } = await call("ok", () =>
      Response.json({
        id: "gen-dec-1",
        model: "typesafe/jev-1.13-20260917",
        output: "hello",
        usage: { input_tokens: 1_000_000, output_tokens: 5, cost: 0.042 },
      }),
    );
    expect(response.status).toBe(200);
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/systemone");
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer or-key");
    expect(JSON.parse(sent[0]!.body).model).toBe("~typesafe/jev-latest");
    expect(record.state).toBe("finalized");
    expect(record.actualCostUsd).toBe("0.042000000000");
    expect(record.usageSource).toBe("provider_reported");
    expect(record.event?.model).toBe("jev/jev-1.13-20260917");
    expect(record.event?.outcome).toBe("completed");
    expect(record.event?.user_id).toBe(account.userId);
    expect(record.event?.api_key_id).toBe(account.apiKeyId);
  });

  test("a provider error keeps the requested model label", async () => {
    const { response, record } = await call("error", () =>
      Response.json({ model: "typesafe/jev-1.13-20260917", error: "unprocessable" }, { status: 422 }),
    );
    expect(response.status).toBe(422);
    expect(record.state).toBe("finalized");
    expect(record.event?.model).toBe("jev/jev-latest");
    expect(record.event?.outcome).toBe("provider_error");
  });

  test("forwards TypeSafe's danger zone opt-in headers and the OpenRouter key", async () => {
    const { sent } = await call("images", () => Response.json({ model: "typesafe/jev-1.13-20260917", output: "hi" }), undefined, {
      "TypeSafe-Danger-Zone-Images": "true",
      "x-other": "dropped",
    });
    expect(sent[0]?.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(sent[0]?.headers.get("x-other")).toBeNull();
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer or-key");
  });

  test("forwards a multipart image upload with the model defaulted", async () => {
    const account = await createTestAccount(sql, "jev-multipart");
    let sent: Request | undefined;
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch: async (input, init) => {
        sent = new Request(String(input), init);
        return Response.json({
          model: "typesafe/jev-1.13-20260917",
          output: "hi",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        });
      },
    });
    const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xd8]);
    const form = new FormData();
    form.append("request", JSON.stringify({ state: { door: "d" }, assets: { d: { part: "door" } } }));
    form.append("door", new File([image], "door.png", { type: "image/png" }));
    const response = await app.handle(
      new Request("http://gateway.test/proxy/v1/jev/v1/systemone", {
        method: "POST",
        headers: { authorization: `Bearer ${account.apiKey}`, "TypeSafe-Danger-Zone-Images": "true" },
        body: form,
      }),
    );
    await response.text();
    await settled();

    expect(response.status).toBe(200);
    expect(sent?.url).toBe("https://openrouter.ai/api/v1/systemone");
    expect(sent?.headers.get("content-type")).toStartWith("multipart/form-data; boundary=");
    expect(sent?.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(sent?.headers.get("authorization")).toBe("Bearer or-key");
    const upstream = await sent!.formData();
    expect([...upstream.keys()]).toEqual(["request", "door"]);
    expect(JSON.parse(String(upstream.get("request")))).toEqual({
      model: "~typesafe/jev-latest",
      state: { door: "d" },
      assets: { d: { part: "door" } },
    });
    expect(new Uint8Array(await (upstream.get("door") as File).arrayBuffer())).toEqual(image);
    const record = await onlyBillingRecord(sql, account.accountId);
    expect(record.actualCostUsd).toBe("0.042000000000");
    expect(record.usageSource).toBe("calculated");
  });

  test("decodes a zstd multipart upload as the TypeSafe SDK sends it", async () => {
    const account = await createTestAccount(sql, "jev-zstd");
    let sent: Request | undefined;
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch: async (input, init) => {
        sent = new Request(String(input), init);
        return Response.json({
          model: "typesafe/jev-1.13-20260917",
          output: "hi",
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        });
      },
    });
    const image = crypto.getRandomValues(new Uint8Array(4096));
    const form = new FormData();
    form.append("request", JSON.stringify({ state: { door: "d" }, assets: { d: { part: "door" } } }));
    form.append("door", new File([image], "door.png", { type: "image/png" }));
    const encoded = new Response(form);
    const response = await app.handle(
      new Request("http://gateway.test/proxy/v1/jev/v1/systemone", {
        method: "POST",
        headers: {
          authorization: `Bearer ${account.apiKey}`,
          "content-type": encoded.headers.get("content-type")!,
          "content-encoding": "zstd",
        },
        body: new Uint8Array(Bun.zstdCompressSync(await encoded.bytes())),
      }),
    );
    await response.text();
    await settled();

    expect(response.status).toBe(200);
    expect(sent?.headers.get("content-encoding")).toBeNull();
    const upstream = await sent!.formData();
    expect(JSON.parse(String(upstream.get("request"))).model).toBe("~typesafe/jev-latest");
    expect(new Uint8Array(await (upstream.get("door") as File).arrayBuffer())).toEqual(image);
    expect((await onlyBillingRecord(sql, account.accountId)).actualCostUsd).toBe("0.042000000000");
  });

  test("rejects a zstd body that decodes past the body limit before dispatch", async () => {
    const account = await createTestAccount(sql, "jev-zstd-bomb");
    const { fetch, upstream } = fakeFetch(() => Response.json({ model: "typesafe/jev-1.13-20260917", output: "hi" }));
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch,
      maxBodyBytes: 64 * 1024,
    });
    const response = await app.handle(
      new Request("http://gateway.test/proxy/v1/jev/systemone", {
        method: "POST",
        headers: { authorization: `Bearer ${account.apiKey}`, "content-type": "application/json", "content-encoding": "zstd" },
        body: new Uint8Array(Bun.zstdCompressSync(JSON.stringify({ input: "a".repeat(1024 * 1024) }))),
      }),
    );

    expect(response.status).toBe(413);
    expect(upstream).toHaveLength(0);
    expect(await billingRecords(sql, account.accountId)).toEqual([]);
  });

  test("rejects a non-Jev model before dispatch", async () => {
    const account = await createTestAccount(sql, "jev-non-jev");
    const { fetch, upstream } = fakeFetch(() => Response.json({ model: "cloudflare/clef-flash" }));
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch,
    });
    const response = await app.handle(
      post("/proxy/v1/jev/systemone", { model: "cloudflare/clef-flash", input: "hi" }, {
        authorization: `Bearer ${account.apiKey}`,
      }),
    );
    expect(response.status).toBe(400);
    expect(upstream).toHaveLength(0);
    expect(await billingRecords(sql, account.accountId)).toEqual([]);
  });

  test("a success without usable usage is charged the hold", async () => {
    const { response, record } = await call("no-usage", () =>
      Response.json({ model: "typesafe/jev-1.13-20260917", output: "hi" }),
    );
    expect(response.status).toBe(200);
    expect([record.state, record.actualCostUsd, record.usageSource]).toEqual(["finalized", "0.020000000000", "fallback"]);
  });

  test("canonicalises prefixed aliases and patch versions to listing ids", async () => {
    const latest = await call("prefixed-latest", () =>
      Response.json({
        model: "typesafe/jev-1.14-20261014",
        output: "hi",
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00000042 },
      }),
      "typesafe/jev-latest",
    );
    expect(latest.response.status).toBe(200);
    expect(JSON.parse(latest.sent[0]!.body).model).toBe("~typesafe/jev-latest");
    expect(latest.record.event?.model).toBe("jev/jev-1.14-20261014");

    const patch = await call("patch", () =>
      Response.json({
        model: "typesafe/jev-1.13-20260917",
        output: "hi",
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00000042 },
      }),
      "jev-1.13.0",
    );
    expect(patch.response.status).toBe(200);
    expect(JSON.parse(patch.sent[0]!.body).model).toBe("typesafe/jev-1.13");
    expect(patch.record.event?.model).toBe("jev/jev-1.13-20260917");
  });

  test("serves the TypeSafe model listing shape filtered to Jev", async () => {
    const account = await createTestAccount(sql, "jev-models");
    const { fetch } = fakeFetch(() => new Response("unexpected", { status: 500 }));
    const app = jevRoutes({
      sql,
      billing,
      settlements,
      enforceIdv: false,
      openRouterApiKey: "or-key",
      catalog: testCatalog(),
      fetch,
    });
    const response = await app.handle(
      new Request("http://gateway.test/proxy/v1/jev/v1/models", {
        headers: { authorization: `Bearer ${account.apiKey}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      models: [
        { name: "jev-1.14", description: "Newest Jev", release_date: "2026-10-14" },
        { name: "jev-latest", description: "Jev alias", release_date: "" },
        { name: "jev-1.13", description: "Previous Jev", release_date: "2026-09-17" },
      ],
    });
  });
});
