import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";

import { Elysia } from "elysia";

import { Usd } from "../../billing/money";
import type { ModelCatalog } from "../../models/catalog";
import { modelPricing } from "../../models/catalog";
import { meterJsonResponse } from "../../providers/json-provider";
import {
  DEFAULT_JEV_MODEL,
  isJevModel,
  modelReleaseDate,
  redactDecisionAssets,
  resolveJevModel,
  SYSTEM_ONE_PATH,
  typeSafeModelName,
} from "../../providers/openrouter/decisions";
import { OPENROUTER } from "../../providers/openrouter/provider";
import {
  openRouterCost,
  openRouterRequestId,
  openRouterTokenUsage,
} from "../../providers/openrouter/usage";
import { jevCost, jevModelLabel, jevResponseModel, jevTokens } from "../../providers/typesafe/provider";
import { jsonWithEtag } from "../etag";
import { HttpError } from "../http-error";
import {
  authorizeProviderRequest,
  defaultRateLimiter,
  type MeteredRouteDependencies,
  parseJsonObject,
  type ProviderRouteInput,
  runProviderRoute,
} from "./shared";

export type JevRouteDependencies = MeteredRouteDependencies & {
  openRouterApiKey: string;
  /** OpenRouter attribution headers (HTTP-Referer, X-Title). */
  attributionHeaders?: Record<string, string>;
  /** The decisions listing, used to validate Jev ids and price fallbacks. */
  catalog?: ModelCatalog;
  baseUrl?: string;
  /** Fixed hold per request; the actual charge comes from reported usage. */
  reservationUsd?: string;
  /**
   * Deprecated fallback price per million input tokens for a Jev response
   * that reports tokens but no cost. Prefer OpenRouter's `usage.cost`.
   */
  inputPricePerMillionTokensUsd?: string;
  /** Largest request body after decompression; defaults to 32 MiB. */
  maxBodyBytes?: number;
};

const unzstd = promisify(zstdDecompress);

/** TypeSafe accepts 32 MiB request bodies; OpenRouter's System One path inherits that. */
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * The TypeSafe SDK zstd-compresses bodies of 1 KiB or more, multipart
 * included. Decoded up front so the JSON can be screened and image parts are
 * forwarded intact; the cap stops a small body expanding without bound.
 */
const decodeBody = async (request: Request, maxBytes: number) => {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  if (!encoding || encoding === "identity") return request;
  if (encoding !== "zstd") throw new HttpError(415, `Unsupported Content-Encoding ${encoding}`);
  const body = await unzstd(await request.bytes(), { maxOutputLength: maxBytes }).catch((error: { code?: string }) => {
    throw error.code === "ERR_BUFFER_TOO_LARGE"
      ? new HttpError(413, `Request body exceeds the ${Math.floor(maxBytes / 1024 / 1024)} MiB limit`)
      : new HttpError(400, "Request body is not valid zstd");
  });
  const headers = new Headers(request.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Request(request.url, { method: request.method, headers, body: new Uint8Array(body), signal: request.signal });
};

/**
 * Jev (TypeSafe's System One model) through OpenRouter's TypeSafe-compatible
 * `/v1/systemone` endpoint. Multipart, zstd, and the `TypeSafe-Danger-Zone-*`
 * headers are forwarded unchanged so the official SDK keeps working with its
 * base URL pointed at `/proxy/v1/jev`.
 */
export const jevRoutes = (deps: JevRouteDependencies) => {
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter();
  const reservation = Usd.parse(deps.reservationUsd ?? "0.02");
  const configuredInputPrice = Usd.parse(deps.inputPricePerMillionTokensUsd ?? "0.042");
  const baseUrl = (deps.baseUrl ?? "https://openrouter.ai/api").replace(/\/$/, "");
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const authorize = (request: Request, rawBody: string) =>
    authorizeProviderRequest(deps, rateLimiter, request, rawBody);

  const upstreamHeaders = (request: Request) => {
    const headers: Record<string, string> = {
      ...(deps.attributionHeaders ?? {}),
      authorization: `Bearer ${deps.openRouterApiKey}`,
    };
    for (const [name, value] of request.headers) {
      if (name.startsWith("typesafe-danger-zone-")) headers[name] = value;
    }
    return headers;
  };

  const systemOne = async (received: Request) => {
    const request = await decodeBody(received, maxBodyBytes);
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      throw new HttpError(413, `Request body exceeds the ${Math.floor(maxBodyBytes / 1024 / 1024)} MiB limit`);
    }

    const form = request.headers.get("content-type")?.startsWith("multipart/form-data")
      ? await request.formData().catch(() => {
          throw new HttpError(400, "Request body must be valid multipart/form-data");
        })
      : null;
    const requestPart = form?.get("request");
    const rawBody = !form
      ? await request.text()
      : typeof requestPart === "string"
        ? requestPart
        : ((await requestPart?.text()) ?? "");

    const body = parseJsonObject(rawBody);
    const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_JEV_MODEL;
    if (!isJevModel(model)) {
      throw new HttpError(400, `Unknown model ${model}. Only Jev models are available.`);
    }
    const resolved = resolveJevModel(model);
    const listed = await deps.catalog?.find("decisions", resolved).catch(() => undefined);
    if (listed === null) {
      throw new HttpError(400, `Unknown model ${model}. Only Jev models are available.`);
    }

    body.model = resolved;
    const requestBody = JSON.stringify(body);
    // The upstream body keeps asset payloads; screening and analytics never see them.
    const redactedBody = redactDecisionAssets(body);
    form?.set("request", requestBody);

    const principal = await authorize(request, redactedBody);
    const listedPricing = listed ? modelPricing(listed) : null;
    const fallbackPerMillion = listedPricing
      ? listedPricing.promptUsd.multiply(1_000_000n)
      : configuredInputPrice;

    const input: ProviderRouteInput = {
      provider: OPENROUTER,
      endpoint: "jev/systemone",
      model: jevModelLabel(body.model),
      estimatedCostUsd: reservation,
      // `gen-dec-*` reconciliation is still unverified, so an unreadable
      // outcome closes at the hold rather than risking a free request.
      uncertainChargeUsd: reservation,
      execute: async () => {
        const upstream = await (deps.fetch ?? fetch)(`${baseUrl}${SYSTEM_ONE_PATH}`, {
          method: "POST",
          headers: form
            ? upstreamHeaders(request)
            : { ...upstreamHeaders(request), "content-type": "application/json" },
          body: form ?? requestBody,
        });
        const metered = await meterJsonResponse(upstream, {
          init: { body: redactedBody },
          requestBody: redactedBody,
          extractCost: openRouterCost,
          fallbackCost: (value) => jevCost(value, fallbackPerMillion),
          extractTokens: (value) => openRouterTokenUsage(value) ?? jevTokens(value),
          extractProviderRequestId: openRouterRequestId,
          mayStillBeCharged: (status) => status === 504 || status === 524,
        });
        // The completion carries the served model for analytics.
        return {
          ...metered,
          completion: metered.completion.then((completion) =>
            metered.response.ok
              ? { ...completion, model: jevModelLabel(jevResponseModel(completion.responseBody), body.model) }
              : completion,
          ),
        };
      },
    };

    const { metered } = await runProviderRoute(deps, request, principal, input);
    return metered.response;
  };

  /**
   * The TypeSafe SDK's `models.list()` expects its own shape, not OpenRouter's
   * `{ data: [...] }`, and only the Jev family is valid on this route.
   */
  const models = async (request: Request) => {
    await authorize(request, "");
    if (!deps.catalog) return jsonWithEtag(request, { models: [] });
    const listing = await deps.catalog.list("decisions").catch(() => {
      throw new HttpError(502, "OpenRouter model listing is unavailable");
    });
    return jsonWithEtag(request, {
      models: listing
        .filter((model) => isJevModel(model.id))
        .map((model) => ({
          name: typeSafeModelName(model.id),
          description: model.description ?? model.name ?? "",
          release_date: modelReleaseDate(model),
        })),
    });
  };

  return new Elysia({ prefix: "/proxy/v1/jev" })
    .post("/systemone", ({ request }) => systemOne(request))
    .get("/models", ({ request }) => models(request))
    .post("/v1/systemone", ({ request }) => systemOne(request))
    .get("/v1/models", ({ request }) => models(request));
};
