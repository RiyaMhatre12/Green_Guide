import axios from "axios";

const MANDI_RESOURCE_ID = "9ef84268-d588-465a-a308-a864a43d0070";
const MANDI_API_URL = `https://api.data.gov.in/resource/${MANDI_RESOURCE_ID}`;

// data.gov.in publishes a public sample key that works for testing but caps
// results at 10 records. Get your own free key at https://data.gov.in
// (My Account -> Generate API Key) and set DATA_GOV_API_KEY in .env for
// production use / higher limits.
const SAMPLE_API_KEY = "579b464db66ec23bdd000001cdd3946e44ce4aad7209ff7b23ac571b";

/** The feed said "too many requests" (HTTP 429). Callers should stop asking and tell the farmer to retry shortly. */
export class MandiRateLimitError extends Error {
  constructor() {
    super("The market price service is busy right now. Please try again in a minute.");
    this.name = "MandiRateLimitError";
  }
}

// The shared public sample key is rate limited for everyone who uses it, so without a personal key
// 429s are routine. Say so once, rather than leaving a wall of identical errors to explain.
let warnedAboutSampleKey = false;
function warnIfSampleKey() {
  if (process.env.DATA_GOV_API_KEY || warnedAboutSampleKey) return;
  warnedAboutSampleKey = true;
  console.warn(
    "DATA_GOV_API_KEY is not set: mandi prices use the shared public sample key, which is limited to 10 records " +
    "and is often rate limited (HTTP 429). Get a free key at https://data.gov.in and add it to backend/.env."
  );
}

// Prices change once a day, so asking again within minutes only spends the rate limit.
// Successful answers are remembered briefly; failures never are. A lookup that is already in
// flight is shared, so a page that asks twice at once makes one request.
export const MANDI_CACHE_TTL_MS = 15 * 60 * 1000;
export const MANDI_EMPTY_TTL_MS = 5 * 60 * 1000; // "nothing found" is also an answer, but may change sooner
const MAX_CACHED = 200;

export function createMandiCache() {
  return { entries: new Map(), inFlight: new Map() };
}
const defaultCache = createMandiCache();

/** Forget every remembered answer (used by tests, so one test's feed never answers for another's). */
export function clearMandiCache() {
  defaultCache.entries.clear();
  defaultCache.inFlight.clear();
}

const cacheKey = ({ commodity, state, district, limit }) =>
  [commodity, state, district, limit].map((v) => String(v ?? "").trim().toLowerCase()).join("|");

/**
 * Fetch current mandi (market) prices for a given crop/commodity, optionally
 * narrowed by state and district. Returns raw AGMARKNET records.
 *
 * Results are cached for a few minutes (see above). Throws MandiRateLimitError on HTTP 429.
 * `deps` lets tests replace the HTTP client, the cache and the clock.
 */
export async function fetchMandiPrices({ commodity, state, district, limit = 10 }, deps = {}) {
  if (!commodity) {
    throw new Error("commodity is required to fetch mandi prices");
  }
  const { http = axios, cache = defaultCache, now = Date.now } = deps;

  const key = cacheKey({ commodity, state, district, limit });
  const hit = cache.entries.get(key);
  if (hit && hit.expires > now()) return hit.records;
  if (hit) cache.entries.delete(key);

  const pending = cache.inFlight.get(key);
  if (pending) return pending;

  warnIfSampleKey();
  const apiKey = process.env.DATA_GOV_API_KEY || SAMPLE_API_KEY;

  const params = {
    "api-key": apiKey,
    format: "json",
    limit,
    "filters[commodity]": commodity
  };
  if (state) params["filters[state]"] = state;
  if (district) params["filters[district]"] = district;

  const request = (async () => {
    let response;
    try {
      response = await http.get(MANDI_API_URL, { params, timeout: 10000 });
    } catch (err) {
      if (err?.response?.status === 429) throw new MandiRateLimitError();
      throw err;
    }
    const records = (response.data?.records || []).map((r) => ({
      state: r.state,
      district: r.district,
      market: r.market,
      commodity: r.commodity,
      variety: r.variety,
      arrivalDate: r.arrival_date,
      minPrice: Number(r.min_price) || null,
      maxPrice: Number(r.max_price) || null,
      modalPrice: Number(r.modal_price) || null
    }));

    if (cache.entries.size >= MAX_CACHED) cache.entries.delete(cache.entries.keys().next().value); // oldest first
    cache.entries.set(key, { records, expires: now() + (records.length > 0 ? MANDI_CACHE_TTL_MS : MANDI_EMPTY_TTL_MS) });
    return records;
  })();

  cache.inFlight.set(key, request);
  try {
    return await request;
  } finally {
    cache.inFlight.delete(key);
  }
}

/**
 * Summarize a set of mandi records into a single average-modal-price figure,
 * useful for a quick headline number in the UI.
 */
export function summarizeMandiRecords(records) {
  const withModal = records.filter((r) => typeof r.modalPrice === "number");
  if (withModal.length === 0) {
    return { averageModalPrice: null, marketsReporting: 0 };
  }
  const avg = withModal.reduce((sum, r) => sum + r.modalPrice, 0) / withModal.length;
  return {
    averageModalPrice: Math.round(avg),
    marketsReporting: withModal.length
  };
}