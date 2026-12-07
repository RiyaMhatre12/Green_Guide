import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import {
  fetchMandiPrices,
  createMandiCache,
  MandiRateLimitError,
  MANDI_CACHE_TTL_MS,
  MANDI_EMPTY_TTL_MS,
} from "../features/loanAssistant/services/mandiPriceService.js";
import { getMandiPriceForLand } from "../features/loanAssistant/controllers/mandiController.js";
import Land from "../features/loanAssistant/models/Land.js";

process.env.DATA_GOV_API_KEY = "test-key"; // keeps the "sample key" warning out of the test output

const record = (market, modal) => ({ state: "Maharashtra", district: "Pune", market, commodity: "Onion", variety: "Local", arrival_date: "01/11/2026", min_price: "1000", max_price: "2000", modal_price: String(modal) });

// A stand-in HTTP client that counts calls and answers from a queue.
function fakeHttp(...answers) {
  const http = { calls: 0, get: async () => {
    const next = answers[Math.min(http.calls, answers.length - 1)];
    http.calls += 1;
    if (next instanceof Error) throw next;
    return { data: { records: next } };
  } };
  return http;
}
const tooMany = () => Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });

test("the same lookup asked twice makes one request", async () => {
  const http = fakeHttp([record("Pune", 1500)]);
  const cache = createMandiCache();
  const a = await fetchMandiPrices({ commodity: "Onion", state: "Maharashtra" }, { http, cache });
  const b = await fetchMandiPrices({ commodity: "Onion", state: "Maharashtra" }, { http, cache });
  assert.equal(http.calls, 1);
  assert.deepEqual(a, b);
  assert.equal(a[0].modalPrice, 1500);
});

test("the cache key ignores case and spacing but not the place", async () => {
  const http = fakeHttp([record("Pune", 1500)]);
  const cache = createMandiCache();
  await fetchMandiPrices({ commodity: "Onion", state: "Maharashtra" }, { http, cache });
  await fetchMandiPrices({ commodity: " onion ", state: "MAHARASHTRA" }, { http, cache });
  assert.equal(http.calls, 1);
  await fetchMandiPrices({ commodity: "Onion", state: "Gujarat" }, { http, cache }); // a different place is a different lookup
  assert.equal(http.calls, 2);
});

test("a cached answer expires: after 15 minutes for prices, after 5 for 'nothing found'", async () => {
  let t = 1_000_000;
  const now = () => t;

  const full = fakeHttp([record("Pune", 1500)]);
  const c1 = createMandiCache();
  await fetchMandiPrices({ commodity: "Onion" }, { http: full, cache: c1, now });
  t += MANDI_CACHE_TTL_MS - 1;
  await fetchMandiPrices({ commodity: "Onion" }, { http: full, cache: c1, now });
  assert.equal(full.calls, 1, "still fresh just before the limit");
  t += 2;
  await fetchMandiPrices({ commodity: "Onion" }, { http: full, cache: c1, now });
  assert.equal(full.calls, 2, "asked again once it has expired");

  t = 1_000_000;
  const empty = fakeHttp([]);
  const c2 = createMandiCache();
  await fetchMandiPrices({ commodity: "Onion" }, { http: empty, cache: c2, now });
  t += MANDI_EMPTY_TTL_MS + 1;
  await fetchMandiPrices({ commodity: "Onion" }, { http: empty, cache: c2, now });
  assert.equal(empty.calls, 2, "an empty answer is remembered for a shorter time");
});

test("two lookups at the same moment share one request", async () => {
  const http = fakeHttp([record("Pune", 1500)]);
  const cache = createMandiCache();
  const [a, b] = await Promise.all([
    fetchMandiPrices({ commodity: "Onion" }, { http, cache }),
    fetchMandiPrices({ commodity: "Onion" }, { http, cache }),
  ]);
  assert.equal(http.calls, 1);
  assert.deepEqual(a, b);
});

test("HTTP 429 becomes MandiRateLimitError, and a failure is never cached", async () => {
  const http = fakeHttp(tooMany(), [record("Pune", 1500)]);
  const cache = createMandiCache();
  await assert.rejects(fetchMandiPrices({ commodity: "Onion" }, { http, cache }), (e) => e instanceof MandiRateLimitError && /try again/i.test(e.message));
  const retry = await fetchMandiPrices({ commodity: "Onion" }, { http, cache });
  assert.equal(http.calls, 2, "the second attempt really went out");
  assert.equal(retry.length, 1);
});

test("other failures keep their own error and are not turned into rate-limit errors", async () => {
  const http = fakeHttp(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
  await assert.rejects(fetchMandiPrices({ commodity: "Onion" }, { http, cache: createMandiCache() }), (e) => !(e instanceof MandiRateLimitError) && /ETIMEDOUT/.test(e.message));
});

test("a commodity is still required", async () => {
  await assert.rejects(fetchMandiPrices({}, { http: fakeHttp([]), cache: createMandiCache() }), /commodity is required/);
});

// ---------- the endpoint ----------

function callEndpoint({ land, http }) {
  const realFind = Land.findOne;
  const realGet = axios.get;
  Land.findOne = async () => land;
  axios.get = http.get;
  const out = { headers: {} };
  const res = {
    status(c) { out.status = c; return this; },
    json(b) { out.body = b; return this; },
    set(k, v) { out.headers[k] = v; return this; },
  };
  const warn = console.warn, error = console.error;
  const logs = [];
  console.warn = (...a) => logs.push(["warn", a.join(" ")]);
  console.error = (...a) => logs.push(["error", a.join(" ")]);
  return getMandiPriceForLand({ params: { landId: "l1" }, query: { farmerId: "f1" } }, res)
    .then(() => ({ ...out, logs }))
    .finally(() => { Land.findOne = realFind; axios.get = realGet; console.warn = warn; console.error = error; });
}

test("when the feed rate limits us the endpoint stops at once and tells the farmer to retry", async () => {
  const http = fakeHttp(tooMany());
  const r = await callEndpoint({ land: { primaryCrop: "Brinjal (Eggplant)", state: "Maharashtra", district: "Pune" }, http });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /try again/i);
  assert.equal(r.headers["Retry-After"], "60");
  assert.equal(http.calls, 1, "it must not go on to try the other names and areas");
  assert.ok(r.logs.every(([level]) => level === "warn"), "a rate limit is a warning, not an error: " + JSON.stringify(r.logs));
});

test("the endpoint still reports an unreachable feed as 502", async () => {
  const http = fakeHttp(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
  const r = await callEndpoint({ land: { primaryCrop: "Onion", state: "Maharashtra", district: "Pune" }, http });
  assert.equal(r.status, 502);
});
