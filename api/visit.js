// 👀 메진남의 메소장부 — 오늘·누적 방문자 수 (Upstash Redis REST)
// 익명 브라우저 ID(무작위 hex)만 하루 1회 세트에 담는다. 개인정보·IP·User-Agent는 저장하지 않는다.
//
// Vercel Storage(Upstash for Redis) 연결 시 자동으로 들어오는 환경변수를 읽는다:
//   KV_REST_API_URL / KV_REST_API_TOKEN   (또는 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
//
// 키:
//   mejin:visit:d:<YYYY-MM-DD>  오늘 방문한 고유 vid 세트 (TTL 14일)
//   mejin:visit:total           누적 (vid × 날짜) 고유 방문 수 정수 카운터

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";

const DAY_TTL_SEC = 14 * 24 * 60 * 60; // 14일
const TOTAL_KEY = "mejin:visit:total";
const VID_RE = /^[a-z0-9]{8,64}$/i;

// 한국 표준시(KST)는 서머타임이 없으므로 UTC+9 고정 오프셋으로 YYYY-MM-DD 를 계산한다.
function kstToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function dayKey(today) {
  return "mejin:visit:d:" + today;
}

async function redis(...args) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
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

function toCount(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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

  const todayStr = kstToday();
  const dKey = dayKey(todayStr);

  try {
    if (method === "POST") {
      const body = readBody(req);
      const vid = String(body.vid == null ? "" : body.vid).trim();
      if (!VID_RE.test(vid)) {
        return res.status(200).json({ ok: false, error: "INVALID_VID" });
      }

      // 하루 1회: 같은 vid 가 오늘 세트에 처음 들어온 순간에만 누적을 +1 하고 TTL을 건다.
      const added = await redis("SADD", dKey, vid);
      if (Number(added) === 1) {
        await redis("INCR", TOTAL_KEY);
        await redis("EXPIRE", dKey, DAY_TTL_SEC);
      }
    }

    const [today, total] = await Promise.all([redis("SCARD", dKey), redis("GET", TOTAL_KEY)]);
    return res.status(200).json({
      ok: true,
      configured: true,
      today: toCount(today),
      total: toCount(total),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
};
