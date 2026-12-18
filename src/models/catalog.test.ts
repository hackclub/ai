import { describe, expect, test } from "bun:test";

import { modelPricing } from "./catalog";

describe("modelPricing", () => {
  test("defaults a missing request price to zero and absent limits to null", () => {
    const pricing = modelPricing({ id: "m", pricing: { prompt: "0", completion: "0" } });
    expect(pricing?.requestUsd.toAtoms()).toBe(0n);
    expect(pricing?.maxCompletionTokens).toBeNull();
  });

  test("parses a per-request price", () => {
    const pricing = modelPricing({ id: "google/lyria-4", pricing: { prompt: "0", completion: "0", request: "0.1" } });
    expect(pricing?.requestUsd.toString()).toBe("0.100000000000");
    expect(pricing?.promptUsd.isZero()).toBeTrue();
    expect(pricing?.completionUsd.isZero()).toBeTrue();
  });

  test("is unknown for a negative request price", () => {
    expect(modelPricing({ id: "m", pricing: { prompt: "0", completion: "0", request: "-1" } })).toBeNull();
  });

  test.each([
    ["no pricing", undefined],
    ["a missing completion price", { prompt: "0" }],
    ["a missing prompt price", { completion: "0" }],
    ["a dynamic (-1) price", { prompt: "-1", completion: "0" }],
    ["a malformed price", { prompt: "1e-7", completion: "0" }],
  ])("is unknown for %s", (_name, pricing) => {
    expect(modelPricing({ id: "m", pricing })).toBeNull();
  });
});
