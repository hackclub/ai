import { memoAsync } from "../cache/memo-async";
import { Usd } from "../billing/money";

export type ModelKind = "language" | "embedding" | "decisions";

/** The subset of OpenRouter's model listing the gateway relies on. */
export type OpenRouterModel = {
  id: string;
  canonical_slug?: string;
  name?: string;
  description?: string;
  created?: number;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    request?: string;
    /** Prices OpenRouter charges instead once the prompt reaches `min_prompt_tokens`. */
    overrides?: Array<{ min_prompt_tokens?: number; prompt?: string; completion?: string }>;
  };
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number | null;
  };
};

export type ModelPricing = {
  promptUsd: Usd;
  completionUsd: Usd;
  requestUsd: Usd;
  /** Null when neither the provider nor the model exposes a limit. */
  maxCompletionTokens: number | null;
  tiers: Array<{ minPromptTokens: number; promptUsd: Usd; completionUsd: Usd }>;
};

export type ModelCatalogOptions = {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  ttlMs?: number;
  headers?: Record<string, string>;
  now?: () => number;
};

type Listing = { data?: unknown };

const nonNegativePrice = (
  value: string | undefined,
  whenMissing: Usd | null,
): Usd | null => {
  if (value === undefined) return whenMissing;
  try {
    const parsed = Usd.parse(value);
    return parsed.isNegative() ? null : parsed;
  } catch {
    return null;
  }
};

/**
 * Prices are only usable when every component parses and is non-negative.
 * OpenRouter uses "-1" for models whose price is not fixed.
 */
export const modelPricing = (model: OpenRouterModel): ModelPricing | null => {
  // A listing without a token price is "unknown", not "free": the proxy
  // then places its unknown-model hold instead of reserving nothing.
  const promptUsd = nonNegativePrice(model.pricing?.prompt, null);
  const completionUsd = nonNegativePrice(model.pricing?.completion, null);
  const requestUsd = nonNegativePrice(model.pricing?.request, Usd.zero);
  if (!promptUsd || !completionUsd || !requestUsd) return null;

  const declared = model.top_provider?.max_completion_tokens;
  const maxCompletionTokens =
    typeof declared === "number" && Number.isSafeInteger(declared) && declared > 0
      ? declared
      : null;

  // A tier price that is missing falls back to the base one; one that does not parse drops the tier.
  const tiers = (model.pricing?.overrides ?? []).flatMap((override) => {
    const minPromptTokens = override.min_prompt_tokens;
    if (typeof minPromptTokens !== "number" || !Number.isSafeInteger(minPromptTokens) || minPromptTokens < 0) return [];
    const tierPrompt = nonNegativePrice(override.prompt, promptUsd);
    const tierCompletion = nonNegativePrice(override.completion, completionUsd);
    return tierPrompt && tierCompletion ? [{ minPromptTokens, promptUsd: tierPrompt, completionUsd: tierCompletion }] : [];
  });

  return { promptUsd, completionUsd, requestUsd, maxCompletionTokens, tiers };
};

/**
 * Caches OpenRouter's model listings. Every model OpenRouter lists is
 * available through the gateway; there is deliberately no allowlist.
 * Fetches are single-flight per kind; a failed refresh serves the previous
 * listing when one exists so a transient upstream error does not take the
 * gateway down.
 */
export class ModelCatalog {
  private readonly fetchImplementation: typeof fetch;
  private readonly memo: ReturnType<typeof memoAsync<ModelKind, OpenRouterModel[]>>;

  constructor(private readonly options: ModelCatalogOptions) {
    this.fetchImplementation = options.fetch ?? fetch;
    this.memo = memoAsync((kind) => this.refresh(kind), {
      ttlMs: options.ttlMs ?? 5 * 60 * 1_000,
      now: options.now ?? Date.now,
    });
  }

  list(kind: ModelKind): Promise<OpenRouterModel[]> {
    return this.memo.get(kind);
  }

  /**
   * The listed model an id resolves to: its own listing, a dated canonical
   * slug, or the base model of a routing variant such as `:nitro`, which
   * OpenRouter does not list separately.
   */
  async find(kind: ModelKind, id: string): Promise<OpenRouterModel | null> {
    const models = await this.list(kind);
    const base = id.split(":")[0];
    return (
      models.find((model) => model.id === id) ??
      models.find((model) => model.canonical_slug === id) ??
      models.find((model) => model.id === base) ??
      null
    );
  }

  private async refresh(kind: ModelKind): Promise<OpenRouterModel[]> {
    const path =
      kind === "embedding"
        ? "/v1/embeddings/models"
        : kind === "decisions"
          ? "/v1/models?output_modalities=decisions"
          : "/v1/models";
    const response = await this.fetchImplementation(
      `${this.options.baseUrl.replace(/\/$/, "")}${path}`,
      {
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          ...(this.options.headers ?? {}),
        },
      },
    );
    if (!response.ok) {
      throw new Error(
        `OpenRouter model listing failed with HTTP ${response.status}`,
      );
    }

    const listing = (await response.json()) as Listing;
    if (!Array.isArray(listing.data)) {
      throw new Error("OpenRouter model listing did not contain a data array");
    }

    const models = (listing.data as OpenRouterModel[]).filter(
      (model) => typeof model?.id === "string",
    );

    return models;
  }
}
