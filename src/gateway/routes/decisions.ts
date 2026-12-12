import { Elysia } from "elysia";

import { Usd } from "../../billing/money";
import type { ModelCatalog } from "../../models/catalog";
import { modelPricing } from "../../models/catalog";
import { OpenRouterAdapter } from "../../providers/openrouter/adapter";
import {
  DECISIONS_PATH,
  decisionsBillable,
  decisionsCostFromPricing,
  estimateDecisionsReservation,
  redactDecisionAssets,
  resolveDecisionsModel,
} from "../../providers/openrouter/decisions";
import { OPENROUTER } from "../../providers/openrouter/provider";
import { jsonWithEtag } from "../etag";
import { HttpError } from "../http-error";
import { ImageTokenRates } from "../image-token-rates";
import {
  authorizeProviderRequest,
  defaultRateLimiter,
  type MeteredRouteDependencies,
  parseJsonObject,
  runProviderRoute,
} from "./shared";

export type DecisionsRouteDependencies = MeteredRouteDependencies & {
  openRouterApiKey: string;
  /** The decisions listing; unavailable means OpenRouter validates the id. */
  catalog?: ModelCatalog;
  adapter?: OpenRouterAdapter;
  baseUrl?: string;
  /** Hold placed when the listing has no usable pricing; defaults to 0.05 USD. */
  unknownModelReservationUsd?: string;
  /** Largest accepted JSON body; defaults to 20 MiB. */
  maxBodyBytes?: number;
  attributionHeaders?: Record<string, string>;
};

const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;

/**
 * OpenRouter's native Decisions API: `POST /proxy/v1/decisions` and
 * `GET /proxy/v1/decisions/models`. JSON only; TypeSafe's multipart and zstd
 * requests belong on `/proxy/v1/jev`.
 */
export const decisionsRoutes = (deps: DecisionsRouteDependencies) => {
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter();
  const unknownModelReservation = Usd.parse(deps.unknownModelReservationUsd ?? "0.05");
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const imageTokenRates = new ImageTokenRates(deps.sql);
  const adapter =
    deps.adapter ??
    new OpenRouterAdapter({ baseUrl: deps.baseUrl, fetch: deps.fetch });

  const decide = async (request: Request) => {
    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.startsWith("multipart/form-data")) {
      throw new HttpError(
        415,
        "The Decisions API accepts JSON only. Use /proxy/v1/jev for TypeSafe multipart requests.",
      );
    }
    const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity") {
      throw new HttpError(415, "The Decisions API accepts uncompressed JSON only");
    }

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > maxBodyBytes) {
      throw new HttpError(
        413,
        `Request body exceeds the ${Math.floor(maxBodyBytes / 1024 / 1024)} MiB limit`,
      );
    }
    const body = parseJsonObject(new TextDecoder().decode(bytes));
    const requested = typeof body.model === "string" ? body.model.trim() : "";
    if (!requested) throw new HttpError(400, "A model must be specified");
    const model = resolveDecisionsModel(requested);

    // Unknown ids are refused before anything is reserved. When the listing
    // itself is unavailable, OpenRouter decides.
    const listed = await deps.catalog?.find("decisions", model).catch(() => undefined);
    if (listed === null) throw new HttpError(400, `${model} is not a valid model ID`);

    // Abuse screening and analytics see the shape of the request, never the
    // base64 image payloads.
    const screeningBody = redactDecisionAssets(body);
    const principal = await authorizeProviderRequest(deps, rateLimiter, request, screeningBody);

    body.model = model;
    body.user = `user_${principal.userId}`;
    const analyticsBody = redactDecisionAssets(body);

    const pricing = listed ? modelPricing(listed) : null;
    const billable = decisionsBillable(body);
    const tokensPerMedia =
      billable.media > 0 && listed ? await imageTokenRates.perImage(listed.id) : 0;
    const estimate = estimateDecisionsReservation({
      pricing,
      billable,
      tokensPerMedia,
      unknownModelReservationUsd: unknownModelReservation,
    });

    const { metered } = await runProviderRoute(deps, request, principal, {
      provider: OPENROUTER,
      endpoint: "decisions",
      model,
      estimatedCostUsd: estimate,
      // `gen-dec-*` reconciliation is still unverified, so an unreadable
      // outcome closes at the hold rather than risking a free request.
      uncertainChargeUsd: estimate,
      execute: () =>
        adapter.execute({
          endpoint: "decisions",
          path: DECISIONS_PATH,
          body,
          apiKey: deps.openRouterApiKey,
          headers: deps.attributionHeaders,
          requestBody: analyticsBody,
          retry: "decisions",
          fallbackCost: pricing
            ? (_value, tokens) => decisionsCostFromPricing(pricing, tokens)
            : undefined,
        }),
    });
    return metered.response;
  };

  return new Elysia({ prefix: "/proxy/v1" })
    .post("/decisions", ({ request }) => decide(request))
    .get("/decisions/models", async ({ request }) => {
      if (!deps.catalog) return jsonWithEtag(request, { data: [] });
      const listing = await deps.catalog.list("decisions").catch(() => {
        throw new HttpError(502, "OpenRouter model listing is unavailable");
      });
      return jsonWithEtag(request, { data: listing });
    });
};
