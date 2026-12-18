import { describe, expect, test } from "bun:test";

import { discountedPrice, formatPerMillion, formatPerRequest } from "./format.ts";

describe("formatPerRequest", () => {
  test.each([
    ["0.1", "$0.10"],
    ["0.04", "$0.04"],
    ["0.0005", "$0.0005"],
    ["0", "Free"],
    [undefined, "N/A"],
    ["not-a-price", "N/A"],
  ] as const)("formats %p as %p", (raw, expected) => {
    expect(formatPerRequest(raw)).toBe(expected);
  });
});

describe("formatPerMillion", () => {
  test("shows per-token prices per million tokens", () => {
    expect(formatPerMillion("0.000001")).toBe("$1.00");
    expect(formatPerMillion("0")).toBe("Free");
    expect(formatPerMillion(undefined)).toBe("N/A");
  });
});

describe("discountedPrice", () => {
  test("applies a percentage off per-request prices too", () => {
    expect(formatPerRequest(discountedPrice("0.1", "20"))).toBe("$0.08");
  });
});
