// 🌐 메진남의 메소장부 — 월드 통합 공유 솔 에르다 조각 시세 (Upstash Redis REST)
// 공식 2026-12-17 KMS 월드 통합 기준 두 그룹(g1/g2)으로 나눠, 최근 7일 익명 표본의 중앙값을 돌려준다.
// 저장하는 것은 { p: 조각 가격(만), t: 시각(ms), v: 익명 브라우저 ID } 뿐이다. 개인정보·IP·User-Agent는 저장하지 않는다.
//
// Vercel Storage(Upstash for Redis) 연결 시 자동으로 들어오는 환경변수를 읽는다 (api/visit.js·api/sync.js 와 동일):
//   KV_REST_API_URL / KV_REST_API_TOKEN   (또는 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
//
// 키:
//   mejin:frag:v1:<g1|g2>   최근 표본 JSON 배열 [{ p, t, v }, ...] (최대 30개, TTL 7일)

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";

const KEY_PREFIX = "mejin:frag:v1:";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_TTL_SEC = 7 * 24 * 60 * 60; // 7일
const MAX_SAMPLES = 30;
const MIN_PRICE = 100;
const MAX_PRICE = 999;
const VID_RE = /^[a-z0-9]{8,64}$/i;
const GROUPS = ["g1", "g2"];

// 운영 도메인에서 온 진짜 브라우저 저장만 받는다 (api/visit.js 와 같은 규칙).
// Vercel 프리뷰 URL·봇/헤드리스/스크립트 요청은 저장하지 않고 현재 시세만 돌려준다.
const ALLOWED_HOST = "mejin-note.vercel.app";
const BOT_UA_RE = /HeadlessChrome|Vercel|bot|crawler|spider|Lighthouse|Playwright|Puppeteer|curl|node|python|go-http/i;

function hostOf(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase();
  } catch (_) {
    return "";
  }
}

function shouldSkipShare(req) {
  const headers = (req && req.headers) || {};
  const ua = String(headers["user-agent"] || "").trim();
  if (!ua) return true;                 // UA 없는 요청은 사람 브라우저가 아니다
  if (BOT_UA_RE.test(ua)) return true;
  const origin = headers.origin ? String(headers.origin) : "";
  if (origin && hostOf(origin) !== ALLOWED_HOST) return true;
  const referer = headers.referer ? String(headers.referer) : "";
  if (referer && hostOf(referer) !== ALLOWED_HOST) return true;
  return false;
}

function redis(...args) {
  return fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  }).then(async (res) => {
    let body = null;
    try {
      body = await res.json();
    } catch (_) {}
    if (!res.ok || !body || body.error) {
      const err = new Error("REDIS_ERROR");
      err.status = res.status;
      err.detail = body && body.error ? String(body.error) : "";
      throw err;
    }
    return body.result;
  });
}

function readBody(req) {
  let body = req && req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (_) {
      body = null;
    }
  }
  if (body && typeof body === "object" && Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(body.toString("utf8"));
    } catch (_) {
      body = null;
    }
  }
  return body && typeof body === "object" ? body : {};
}

function readQuery(req) {
  const q = req && req.query;
  if (q && typeof q === "object") return q;
  try {
    const url = new URL(String((req && req.url) || "/"), "http://localhost");
    const out = {};
    url.searchParams.forEach((v, k) => { out[k] = v; });
    return out;
  } catch (_) {
    return {};
  }
}

// group: 없거나 비면 기본 g1. g1/g2 외의 값은 잘못된 요청으로 거절한다.
function readGroup(value) {
  if (value === undefined || value === null) return "g1";
  const g = String(value).trim().toLowerCase();
  if (!g) return "g1";
  return GROUPS.indexOf(g) >= 0 ? g : null;
}

function groupKey(group) {
  return KEY_PREFIX + group;
}

// 저장된 JSON 배열을 안전하게 파싱하고, 값 범위(100~999 정수)를 벗어난 표본은 버린다.
function parseSamples(raw) {
  let arr = raw;
  if (typeof raw === "string") {
    try {
      arr = JSON.parse(raw);
    } catch (_) {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (!s || typeof s !== "object") continue;
    const p = Number(s.p);
    const t = Number(s.t);
    if (!Number.isInteger(p) || p < MIN_PRICE || p > MAX_PRICE) continue;
    if (!Number.isFinite(t) || t <= 0) continue;
    out.push({ p, t, v: String(s.v == null ? "" : s.v).slice(0, 64) });
  }
  return out;
}

// 7일 지난 표본 제거 + 최신 30개만 유지 (오래된 순 정렬)
function pruneSamples(samples, now) {
  const cutoff = now - WEEK_MS;
  const fresh = samples.filter((s) => s.t >= cutoff);
  fresh.sort((a, b) => a.t - b.t);
  return fresh.length > MAX_SAMPLES ? fresh.slice(-MAX_SAMPLES) : fresh;
}

function medianOf(samples) {
  if (!samples.length) return null;
  const nums = samples.map((s) => s.p).sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  const med = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Math.round(med);
}

function summarize(group, samples) {
  let updatedAt = null;
  for (let i = 0; i < samples.length; i++) {
    if (updatedAt === null || samples[i].t > updatedAt) updatedAt = samples[i].t;
  }
  return {
    ok: true,
    group,
    price: medianOf(samples),
    count: samples.length,
    updatedAt,
  };
}

async function loadSamples(group, now) {
  const raw = await redis("GET", groupKey(group));
  const stored = parseSamples(raw);
  const pruned = pruneSamples(stored, now);
  // 오래된 표본이 있으면 GET 때도 조용히 정리해 둔다.
  if (pruned.length !== stored.length || (raw !== null && raw !== undefined && stored.length === 0 && pruned.length === 0)) {
    try {
      if (pruned.length > 0) {
        await redis("SET", groupKey(group), JSON.stringify(pruned), "EX", WEEK_TTL_SEC);
      } else {
        await redis("DEL", groupKey(group));
      }
    } catch (_) {}
  }
  return pruned;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const configured = Boolean(REDIS_URL && REDIS_TOKEN);
  const method = String((req && req.method) || "GET").toUpperCase();

  if (method !== "GET" && method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "METHOD_NOT_ALLOWED" });
  }
  if (!configured) {
    return res.status(200).json({ ok: false, error: "NOT_CONFIGURED" });
  }

  const now = Date.now();

  try {
    if (method === "GET") {
      const group = readGroup(readQuery(req).group);
      if (!group) return res.status(400).json({ ok: false, error: "INVALID_GROUP" });
      const samples = await loadSamples(group, now);
      return res.status(200).json(summarize(group, samples));
    }

    // POST: { group, price, vid }
    const body = readBody(req);
    const group = readGroup(body.group);
    if (!group) return res.status(400).json({ ok: false, error: "INVALID_GROUP" });

    // 100 ~ 999만 정수만 받는다. 1000만 이상(이스터에그)·100만 미만·소수·문자열은 절대 저장하지 않는다.
    const rawPrice = body.price;
    if (typeof rawPrice !== "number" || !Number.isInteger(rawPrice) ||
        rawPrice < MIN_PRICE || rawPrice > MAX_PRICE) {
      return res.status(400).json({ ok: false, error: "INVALID_PRICE" });
    }
    const price = rawPrice;

    const vid = String(body.vid == null ? "" : body.vid).trim();
    if (!VID_RE.test(vid)) {
      return res.status(400).json({ ok: false, error: "INVALID_VID" });
    }

    if (shouldSkipShare(req)) {
      // 봇·프리뷰·스크립트 요청은 저장하지 않고 현재 시세만 돌려준다
      const samples = await loadSamples(group, now);
      return res.status(200).json(Object.assign(summarize(group, samples), { skipped: true }));
    }

    const stored = parseSamples(await redis("GET", groupKey(group)));
    const pruned = pruneSamples(stored, now);
    // 같은 브라우저(vid)가 여러 번 저장하면 새 표본을 더하지 않고 최신 값으로 덮어써 중앙값이 쏠리지 않게 한다.
    const withoutMe = pruned.filter((s) => !s.v || s.v !== vid);
    withoutMe.push({ p: price, t: now, v: vid });
    const next = pruneSamples(withoutMe, now);

    await redis("SET", groupKey(group), JSON.stringify(next), "EX", WEEK_TTL_SEC);
    return res.status(200).json(summarize(group, next));
  } catch (err) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
};
