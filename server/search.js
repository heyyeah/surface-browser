import { clampNumber, firstString, parseNonNegativeInteger, parsePositiveInteger } from "./env.js";
import { ProviderConfigError, sendPolicyError } from "./errors.js";
import { isAllowedImageUrl, isAllowedLink, isDuplicateImageReference, parseDimension, passesDimensionHeuristic } from "./extract.js";
import { createInFlightRequests } from "./in-flight.js";
import {
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  browserUserAgent,
  fetchWithTimeout,
  providerBillingContext,
  readJsonResponse,
  readResponseBuffer
} from "./net-policy.js";
import { logApiQuery } from "./query-log.js";
import {
  DEFAULT_LIMIT,
  getImageSearchProvider,
  getStringSetting,
  isMuseumSafeEnabled,
  isMuseumSafeTextBlocked
} from "./settings.js";

const SEARCH_QUERY_MAX_CHARS = parsePositiveInteger(process.env.SEARCH_QUERY_MAX_CHARS, 200);

// In-memory search LRU. A cache hit costs nothing and is deliberately not
// counted against a cap.
const SEARCH_CACHE_MAX = parseNonNegativeInteger(process.env.SEARCH_CACHE_MAX, 500);
const SEARCH_CACHE_TTL_MS = parseNonNegativeInteger(process.env.SEARCH_CACHE_TTL_MS, 24 * 60 * 60_000);

export const searchResultCache = new Map();

const inFlightSearches = createInFlightRequests();

// index.js state, handed over by initSearch() once it exists.
let killSwitch;
let spendGuard;
let getSpendClientKey;

export function initSearch(deps) {
  ({ killSwitch, spendGuard, getSpendClientKey } = deps);
}

export async function handleImageSearch(req, res) {
  if (killSwitch.isEngaged()) {
    res.status(503).json({ error: "disabled" });
    return;
  }
  const query = normalizeSearchQuery(req.query.q || req.query.query);
  if (!query) {
    res.status(400).json({ error: "Missing image search query" });
    return;
  }
  if (isMuseumSafeTextBlocked(query)) {
    res.status(400).json({ error: "This request is not available in museum-safe mode" });
    return;
  }

  const limit = clampNumber(req.query.limit, 1, DEFAULT_LIMIT, DEFAULT_LIMIT);
  const startedAt = Date.now();

  // Cache first, budget second: a repeat query costs the provider nothing, so
  // it must not consume the day's quota either.
  const cacheKey = buildSearchCacheKey(getImageSearchProvider(), query, limit);
  const cachedSelection = getCachedSearchResult(cacheKey);
  if (cachedSelection) {
    logApiQuery("imageSearch.cached", {
      query,
      provider: cachedSelection.provider,
      limit,
      items: cachedSelection.items.length,
      durationMs: Date.now() - startedAt
    });
    res.json(buildImageSearchResponse(query, cachedSelection, limit));
    return;
  }
  if (await inFlightSearches.follow(cacheKey, res)) {
    return;
  }

  const reservation = spendGuard.reserve("search", { key: getSpendClientKey(req), amount: 1 });
  if (!reservation.ok) {
    logApiQuery("imageSearch.budget", {
      query,
      provider: getImageSearchProvider(),
      limit,
      scope: reservation.reason,
      durationMs: Date.now() - startedAt
    });
    res.status(429).json({ error: "budget", scope: reservation.reason });
    return;
  }
  inFlightSearches.lead(cacheKey, res);

  const providerBilling = { billed: false };
  try {
    const selected = await providerBillingContext.run(providerBilling, () => searchImages(query, limit));
    storeSearchResult(cacheKey, selected);
    logApiQuery("imageSearch.complete", {
      query,
      provider: selected.provider,
      limit,
      items: selected.items.length,
      durationMs: Date.now() - startedAt
    });
    res.json(buildImageSearchResponse(query, selected, limit));
  } catch (err) {
    // Refund only if the provider never sent a usable response. Once it has
    // (providerBilling.billed), or the failure is an abort/timeout with an unknown
    // outcome, the query may already be billed; releasing on any error would let a
    // flaky decode or slow response double as a free requery.
    if (!providerBilling.billed && err?.name !== "AbortError") {
      spendGuard.release(reservation);
    }
    if (sendPolicyError(res, err)) {
      return;
    }
    const status = err instanceof ProviderConfigError ? 501 : 502;
    logApiQuery("imageSearch.failed", {
      query,
      provider: getImageSearchProvider(),
      limit,
      status,
      durationMs: Date.now() - startedAt,
      error: err.message
    });
    res.status(status).json({ error: `Image search failed: ${err.message}` });
  }
}

export function normalizeSearchQuery(raw, maxChars = SEARCH_QUERY_MAX_CHARS) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, maxChars)
    // The cut can halve an emoji, which encodeURIComponent refuses.
    .toWellFormed();
}

function buildImageSearchResponse(query, selected, limit) {
  return {
    sourceUrl: `image-search:${query}`,
    title: `Image search: ${query}`,
    items: selected.items.slice(0, limit),
    meta: {
      method: `image_search_${selected.provider}`,
      warnings: selected.warnings
    }
  };
}

function buildSearchCacheKey(provider, query, limit) {
  return `${provider}\0${query.toLowerCase()}\0${limit}`;
}

function getCachedSearchResult(key) {
  if (!SEARCH_CACHE_MAX) {
    return null;
  }
  const entry = searchResultCache.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() >= entry.expiresAt) {
    searchResultCache.delete(key);
    return null;
  }
  // Re-insert so the Map's insertion order is LRU order, then hand back a
  // detached copy — the route slices and the caller must never mutate the entry.
  searchResultCache.delete(key);
  searchResultCache.set(key, entry);
  return cloneSearchSelection(entry.selected);
}

function storeSearchResult(key, selected) {
  if (!SEARCH_CACHE_MAX || !SEARCH_CACHE_TTL_MS || !selected?.items?.length) {
    return;
  }
  searchResultCache.set(key, {
    expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
    selected: cloneSearchSelection(selected)
  });
  while (searchResultCache.size > SEARCH_CACHE_MAX) {
    const oldest = searchResultCache.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    searchResultCache.delete(oldest);
  }
}

function cloneSearchSelection(selected) {
  return {
    provider: selected.provider,
    warnings: [...(selected.warnings || [])],
    items: selected.items.map((item) => ({ ...item }))
  };
}

export async function searchImages(query, limit) {
  const provider = getImageSearchProvider();
  if (provider === "custom") {
    return {
      provider,
      warnings: [],
      items: await searchImagesViaCustomEndpoint(query, limit)
    };
  }
  if (provider === "serper") {
    return {
      provider,
      warnings: [],
      items: await searchImagesViaSerper(query, limit)
    };
  }
  if (provider === "brave") {
    return {
      provider,
      warnings: [],
      items: await searchImagesViaBrave(query, limit)
    };
  }

  return {
    provider: "ddg",
    warnings: ["DuckDuckGo image search is an unofficial no-key fallback and may break if the page shape changes."],
    items: await searchImagesViaDuckDuckGo(query, limit)
  };
}

async function searchImagesViaCustomEndpoint(query, limit) {
  if (!getStringSetting("IMAGE_SEARCH_ENDPOINT")) {
    throw new ProviderConfigError("IMAGE_SEARCH_ENDPOINT is required for IMAGE_SEARCH_PROVIDER=custom");
  }
  const endpoint = new URL(getStringSetting("IMAGE_SEARCH_ENDPOINT"));
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("limit", String(limit));
  if (isMuseumSafeEnabled()) {
    endpoint.searchParams.set("safe", "1");
  }
  const response = await fetchWithTimeout(
    endpoint.toString(),
    {
      headers: {
        "user-agent": browserUserAgent(),
        "accept": "application/json"
      }
    },
    REQUEST_TIMEOUT_MS,
    {
      applyHostAllowlist: false,
      allowPrivateAddress: true,
      allowNonStandardPort: true
    }
  );
  const payload = await readJsonResponse(response, "Custom image search endpoint");
  return normalizeImageSearchPayload(payload, limit);
}

async function searchImagesViaSerper(query, limit) {
  if (!getStringSetting("SERPER_API_KEY")) {
    throw new ProviderConfigError("SERPER_API_KEY is required for IMAGE_SEARCH_PROVIDER=serper");
  }
  const response = await fetchWithTimeout(
    "https://google.serper.dev/images",
    {
      method: "POST",
      headers: {
        "X-API-KEY": getStringSetting("SERPER_API_KEY"),
        "content-type": "application/json",
        "accept": "application/json"
      },
      body: JSON.stringify({
        q: query,
        num: limit,
        ...(isMuseumSafeEnabled() ? { safe: "active" } : {})
      })
    },
    REQUEST_TIMEOUT_MS,
    { applyHostAllowlist: false }
  );
  const payload = await readJsonResponse(response, "Serper image search");
  return normalizeImageSearchPayload(payload.images || payload.results || payload, limit);
}

async function searchImagesViaBrave(query, limit) {
  if (!getStringSetting("BRAVE_SEARCH_API_KEY")) {
    throw new ProviderConfigError("BRAVE_SEARCH_API_KEY is required for IMAGE_SEARCH_PROVIDER=brave");
  }
  const endpoint = new URL("https://api.search.brave.com/res/v1/images/search");
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("count", String(limit));
  endpoint.searchParams.set("safesearch", "strict");
  const response = await fetchWithTimeout(
    endpoint.toString(),
    {
      headers: {
        "X-Subscription-Token": getStringSetting("BRAVE_SEARCH_API_KEY"),
        "accept": "application/json"
      }
    },
    REQUEST_TIMEOUT_MS,
    { applyHostAllowlist: false }
  );
  const payload = await readJsonResponse(response, "Brave image search");
  return normalizeImageSearchPayload(payload.results || payload.images || payload, limit);
}

async function searchImagesViaDuckDuckGo(query, limit) {
  const searchUrl = new URL("https://duckduckgo.com/");
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("iax", "images");
  searchUrl.searchParams.set("ia", "images");
  if (isMuseumSafeEnabled()) {
    searchUrl.searchParams.set("kp", "1");
  }

  const searchResponse = await fetchWithTimeout(
    searchUrl.toString(),
    {
      headers: {
        "user-agent": browserUserAgent(),
        "accept": "text/html,application/xhtml+xml"
      }
    },
    REQUEST_TIMEOUT_MS,
    { applyHostAllowlist: false }
  );
  if (!searchResponse.ok) {
    throw new Error(`DuckDuckGo token request returned HTTP ${searchResponse.status}`);
  }
  const html = (await readResponseBuffer(searchResponse, Math.min(MAX_RESPONSE_BYTES, 2 * 1024 * 1024))).toString("utf8");
  const vqd = extractDuckDuckGoVqd(html);
  if (!vqd) {
    throw new Error("DuckDuckGo image token was not found");
  }

  const imageUrl = new URL("https://duckduckgo.com/i.js");
  imageUrl.searchParams.set("l", "us-en");
  imageUrl.searchParams.set("o", "json");
  imageUrl.searchParams.set("q", query);
  imageUrl.searchParams.set("vqd", vqd);
  imageUrl.searchParams.set("f", ",,,");
  if (isMuseumSafeEnabled()) {
    imageUrl.searchParams.set("p", "1");
  }

  const imageResponse = await fetchWithTimeout(
    imageUrl.toString(),
    {
      headers: {
        "user-agent": browserUserAgent(),
        "accept": "application/json",
        "referer": searchUrl.toString()
      }
    },
    REQUEST_TIMEOUT_MS,
    { applyHostAllowlist: false }
  );
  const payload = await readJsonResponse(imageResponse, "DuckDuckGo image search");
  return normalizeImageSearchPayload(payload.results || payload, limit);
}

function extractDuckDuckGoVqd(html) {
  const patterns = [
    /vqd=['"]([^'"]+)['"]/i,
    /vqd=([^&"']+)/i,
    /"vqd"\s*:\s*"([^"]+)"/i
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

function normalizeImageSearchPayload(payload, limit) {
  const candidates = Array.isArray(payload)
    ? payload
    : payload?.items || payload?.images || payload?.results || [];
  const items = [];
  const seenImages = new Map();

  for (const candidate of candidates) {
    if (items.length >= limit) {
      break;
    }
    const item = normalizeImageSearchItem(candidate);
    if (!item || !isAllowedImageUrl(item.imageUrl)) {
      continue;
    }
    if (item.linkUrl && !isAllowedLink(item.linkUrl)) {
      item.linkUrl = null;
    }
    if (isDuplicateImageReference(item.imageUrl, item.linkUrl, seenImages)) {
      continue;
    }
    if (!passesDimensionHeuristic(item.imageUrl, item.linkUrl, item.width, item.height)) {
      continue;
    }
    items.push(item);
  }

  return items;
}

function normalizeImageSearchItem(candidate) {
  if (!candidate || typeof candidate !== "object") {
    return null;
  }

  const properties = candidate.properties && typeof candidate.properties === "object"
    ? candidate.properties
    : {};
  const thumbnail = candidate.thumbnail && typeof candidate.thumbnail === "object"
    ? candidate.thumbnail
    : {};

  const imageUrl = firstString(
    candidate.imageUrl,
    candidate.image,
    properties.url,
    thumbnail.src,
    thumbnail.url,
    candidate.thumbnailUrl,
    candidate.thumbnail
  );
  const linkUrl = firstString(
    candidate.link,
    candidate.linkUrl,
    candidate.url,
    candidate.source,
    candidate.sourceUrl,
    candidate.hostPageUrl,
    properties.source
  );

  if (!imageUrl) {
    return null;
  }

  return {
    imageUrl,
    linkUrl: linkUrl && linkUrl !== imageUrl ? linkUrl : null,
    width: parseDimension(firstString(candidate.imageWidth, candidate.width, properties.width)),
    height: parseDimension(firstString(candidate.imageHeight, candidate.height, properties.height))
  };
}
