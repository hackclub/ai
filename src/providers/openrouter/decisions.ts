import { estimateLanguageReservation } from "../../billing/estimate-language-reservation";
import { Usd } from "../../billing/money";
import type { ModelPricing } from "../../models/catalog";

/** OpenRouter's native Decisions API path, relative to `OPENROUTER_BASE_URL`. */
export const DECISIONS_PATH = "/alpha/decisions";

/** OpenRouter's TypeSafe-compatible System One path, relative to `OPENROUTER_BASE_URL`. */
export const SYSTEM_ONE_PATH = "/v1/systemone";

export const DEFAULT_JEV_MODEL = "jev-latest";

/**
 * Decisions models return typed answers, not generated text, and most of them
 * price completion at zero. Reserve a small output ceiling anyway so a future
 * model with a real completion price cannot place a 200k-token hold.
 */
export const DECISIONS_MAX_OUTPUT_TOKENS = 2_000;

const TOKENS_PER_PRICE_UNIT = 1_000_000n;

const BARE_JEV = /^jev(?:-[a-z0-9.]+)?$/i;
const PREFIXED_JEV = /^(~?typesafe)\/(jev(?:-[a-z0-9.]+)?)$/i;

/** A bare TypeSafe id or an author-prefixed Jev id; both are Jev-family models. */
export const isJevModel = (id: string): boolean => {
  const trimmed = id.trim();
  return BARE_JEV.test(trimmed) || PREFIXED_JEV.test(trimmed);
};

/**
 * TypeSafe versioned ids carry a patch release (`jev-1.14.0`), while
 * OpenRouter lists the minor (`typesafe/jev-1.14`). `jev-preview` has no
 * separate OpenRouter listing, so it follows the latest release.
 */
const normalizedJevName = (name: string): string => {
  const lower = name.toLowerCase();
  if (lower === "jev-preview") return "jev-latest";
  return lower.replace(/^(jev-\d+\.\d+)\.0$/, "$1");
};

/**
 * The OpenRouter id to send for a TypeSafe/System One request. Bare ids get
 * the `typesafe/` namespace; `jev-latest` (however it was prefixed) becomes
 * OpenRouter's `~typesafe/jev-latest` alias, and other prefixed ids are
 * canonicalised to the listing's `typesafe/jev-<minor>` form.
 */
export const resolveJevModel = (id: string): string => {
  const trimmed = id.trim();
  const prefixed = PREFIXED_JEV.exec(trimmed);
  const normalized = normalizedJevName(prefixed ? prefixed[2]! : trimmed);
  return normalized === "jev-latest"
    ? "~typesafe/jev-latest"
    : `typesafe/${normalized}`;
};

/** Resolve Jev aliases for the Decisions API; every other id passes through. */
export const resolveDecisionsModel = (id: string): string =>
  isJevModel(id) ? resolveJevModel(id) : id.trim();

/** The bare TypeSafe name for a listing entry, e.g. `jev-1.14` or `jev-latest`. */
export const typeSafeModelName = (id: string): string =>
  normalizedJevName(id.replace(/^~?typesafe\//, "").trim());

/** A `YYYY-MM-DD` release date from the canonical slug, else the listing time. */
export const modelReleaseDate = (model: {
  canonical_slug?: string;
  created?: number;
}): string => {
  const dated = /-(\d{4})(\d{2})(\d{2})$/.exec(model.canonical_slug ?? "");
  if (dated) return `${dated[1]}-${dated[2]}-${dated[3]}`;
  return typeof model.created === "number"
    ? new Date(model.created * 1_000).toISOString().slice(0, 10)
    : "";
};

const REDACTED = "[redacted]";

/**
 * The body stored for abuse screening and analytics, with every asset's
 * base64 payload removed. The request forwarded upstream keeps the payload.
 */
export const redactDecisionAssets = (body: Record<string, unknown>): string => {
  const assets = body.assets;
  if (assets === null || typeof assets !== "object" || Array.isArray(assets)) {
    return JSON.stringify(body);
  }
  const redactedAssets = Object.fromEntries(
    Object.entries(assets as Record<string, unknown>).map(([key, asset]) => {
      if (asset === null || typeof asset !== "object" || Array.isArray(asset)) {
        return [key, asset];
      }
      return [key, { ...(asset as Record<string, unknown>), data_base64: REDACTED }];
    }),
  );
  return JSON.stringify({ ...body, assets: redactedAssets });
};

const MEDIA_PART_TYPES = new Set([
  "image_url",
  "input_image",
  "input_audio",
  "video_url",
  "file",
]);

type WithoutMedia = { value: unknown; media: number };

/**
 * The billable shape of a value: media payloads (base64 images, audio, video,
 * files) are dropped and counted. A short URL and a large base64 image are the
 * same input, so they are reserved by occurrence instead of by byte length.
 */
const withoutMedia = (value: unknown): WithoutMedia => {
  if (Array.isArray(value)) {
    const parts = value.map(withoutMedia);
    return {
      value: parts.map((part) => part.value),
      media: parts.reduce((sum, part) => sum + part.media, 0),
    };
  }
  if (value === null || typeof value !== "object") {
    return { value, media: 0 };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.type === "string" && MEDIA_PART_TYPES.has(record.type)) {
    return { value: { type: record.type }, media: 1 };
  }
  let media = 0;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    const part = withoutMedia(field);
    media += part.media;
    result[key] = part.value;
  }
  return { value: result, media };
};

export type DecisionsBillable = {
  serializedBillableInput: string;
  media: number;
};

/**
 * The prompt text and media count a Decisions request is reserved on. Only
 * `state` and `questions` carry billable input; `model`, routing preferences,
 * and tracing metadata do not. Each asset is counted once, and its base64
 * payload never reaches the estimate as text.
 */
export const decisionsBillable = (
  body: Record<string, unknown>,
): DecisionsBillable => {
  const state = withoutMedia(body.state);
  const questions = withoutMedia(body.questions);
  const assets =
    body.assets !== null &&
    typeof body.assets === "object" &&
    !Array.isArray(body.assets)
      ? Object.keys(body.assets as Record<string, unknown>).length
      : 0;
  return {
    serializedBillableInput: JSON.stringify({
      state: state.value,
      questions: questions.value,
    }),
    media: state.media + questions.media + assets,
  };
};

/** The hold for a Decisions request, or the unknown-model hold without pricing. */
export const estimateDecisionsReservation = (input: {
  pricing: ModelPricing | null;
  billable: DecisionsBillable;
  tokensPerMedia: number;
  unknownModelReservationUsd: Usd;
}): Usd => {
  if (!input.pricing) return input.unknownModelReservationUsd;
  const maxCompletionTokens = Math.min(
    input.pricing.maxCompletionTokens ?? DECISIONS_MAX_OUTPUT_TOKENS,
    DECISIONS_MAX_OUTPUT_TOKENS,
  );
  return estimateLanguageReservation({
    serializedBillableInput: input.billable.serializedBillableInput,
    images: input.billable.media,
    tokensPerImage: input.tokensPerMedia,
    inputTokenPriceUsd: input.pricing.promptUsd.toString(),
    outputTokenPriceUsd: input.pricing.completionUsd.toString(),
    modelMaxOutputTokens: maxCompletionTokens,
    fixedCostUsd: input.pricing.requestUsd.toString(),
    tiers: input.pricing.tiers.map((tier) => ({
      minPromptTokens: tier.minPromptTokens,
      inputTokenPriceUsd: tier.promptUsd.toString(),
      outputTokenPriceUsd: tier.completionUsd.toString(),
    })),
  }).amountUsd;
};

/**
 * The listing price for the tokens a response actually used, including the
 * request fee and the highest applicable tier. Used only when the provider
 * reported tokens but no authoritative cost.
 */
export const decisionsCostFromPricing = (
  pricing: ModelPricing,
  tokens: { inputTokens: number; outputTokens: number },
): Usd => {
  const tier = pricing.tiers
    .filter((candidate) => tokens.inputTokens >= candidate.minPromptTokens)
    .sort((a, b) => b.minPromptTokens - a.minPromptTokens)[0];
  const prompt = tier?.promptUsd ?? pricing.promptUsd;
  const completion = tier?.completionUsd ?? pricing.completionUsd;
  return prompt
    .multiply(BigInt(tokens.inputTokens))
    .add(completion.multiply(BigInt(tokens.outputTokens)))
    .add(pricing.requestUsd);
};

/** Input tokens priced at `pricePerMillion`; used only as a Jev fallback. */
export const jevTokenCost = (body: unknown, pricePerMillion: Usd): Usd | null => {
  if (body === null || typeof body !== "object") return null;
  const usage = (body as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== "object") return null;
  const input = (usage as { input_tokens?: unknown }).input_tokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) {
    return null;
  }
  return Usd.fromAtoms(
    (pricePerMillion.toAtoms() * BigInt(input)) / TOKENS_PER_PRICE_UNIT,
  );
};
