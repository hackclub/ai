import { Usd } from "../../billing/money";
import type { NormalizedUsage } from "../types";
import { nonNegativeInteger } from "../values";

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;

const cost = (value: unknown): Usd | null => {
  try {
    if (typeof value === "number") {
      const parsed = Usd.fromNumber(value);
      return parsed.isNegative() ? null : parsed;
    }
    if (typeof value === "string") {
      const parsed = Usd.parse(value);
      return parsed.isNegative() ? null : parsed;
    }
  } catch {
    return null;
  }
  return null;
};

export const openRouterRequestId = (value: unknown): string | null => {
  const root = asRecord(value);
  if (!root) return null;
  if (typeof root.id === "string") return root.id;

  const response = asRecord(root.response);
  return response && typeof response.id === "string" ? response.id : null;
};

/** The upstream OpenRouter routed the request to, e.g. "Anthropic". */
export const openRouterServedBy = (value: unknown): string | null => {
  const root = asRecord(value);
  const provider = root?.provider ?? asRecord(root?.response)?.provider;
  return typeof provider === "string" && provider.length > 0 ? provider : null;
};

/** The model OpenRouter ran, which is a fallback when the requested one was unavailable. */
export const openRouterServedModel = (value: unknown): string | null => {
  const root = asRecord(value);
  const model = root?.model ?? asRecord(root?.response)?.model;
  return typeof model === "string" && model.length > 0 ? model : null;
};

const usageRecord = (value: unknown): UnknownRecord | null => {
  const root = asRecord(value);
  if (!root) return null;
  const response = asRecord(root.response);
  return asRecord(root.usage) ?? asRecord(response?.usage);
};

/**
 * The authoritative cost OpenRouter charged, or null when it did not report
 * one. Decisions responses mark `cost` optional, so callers that can price
 * tokens themselves need this separately from `openRouterUsage`.
 */
export const openRouterCost = (value: unknown): Usd | null => {
  const usage = usageRecord(value);
  if (!usage) return null;
  const costDetails = asRecord(usage.cost_details);
  const charged = cost(usage.cost);
  const upstream = cost(costDetails?.upstream_inference_cost);
  // With BYOK, `cost` is only OpenRouter's fee; the provider bills the rest to our key.
  return usage.is_byok === true
    ? upstream && (charged ? upstream.add(charged) : upstream)
    : (charged ?? upstream);
};

/** Token counts from any OpenRouter usage block, whether or not it has a cost. */
export const openRouterTokenUsage = (
  value: unknown,
): Pick<NormalizedUsage, "inputTokens" | "outputTokens" | "totalTokens"> | null => {
  const usage = usageRecord(value);
  if (!usage) return null;
  const inputTokens =
    nonNegativeInteger(usage.prompt_tokens ?? usage.input_tokens) ?? 0;
  const outputTokens =
    nonNegativeInteger(usage.completion_tokens ?? usage.output_tokens) ?? 0;
  const reportedTotal = nonNegativeInteger(usage.total_tokens) ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens:
      reportedTotal > 0 ? reportedTotal : inputTokens + outputTokens,
  };
};

export const openRouterUsage = (value: unknown): NormalizedUsage | null => {
  const totalCost = openRouterCost(value);
  const tokens = openRouterTokenUsage(value);
  if (!totalCost || !tokens) return null;
  return { ...tokens, costUsd: totalCost };
};

/**
 * Usage that falls back to a caller-supplied price when OpenRouter reported
 * tokens but no cost. The completion is marked `calculated` so settlement
 * records it as derived rather than provider-reported.
 */
export const openRouterUsageWithFallback = (
  value: unknown,
  fallbackCost: (
    value: unknown,
    tokens: { inputTokens: number; outputTokens: number },
  ) => Usd | null,
): NormalizedUsage | null => {
  const reported = openRouterUsage(value);
  if (reported) return reported;
  const tokens = openRouterTokenUsage(value);
  if (!tokens) return null;
  const calculated = fallbackCost(value, tokens);
  if (!calculated) return null;
  return { ...tokens, costUsd: calculated, costSource: "calculated" };
};
