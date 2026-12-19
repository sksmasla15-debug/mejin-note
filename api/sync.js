// ☁️ 메진남의 메소장부 — 가상 아이디·비번 클라우드 동기화 (Upstash Redis REST)
// 이메일·전화·인증 없음. 비밀번호는 scrypt 해시로만 저장하고, 원문은 절대 저장하지 않는다.
//
// Vercel Storage(Upstash for Redis) 연결 시 자동으로 들어오는 환경변수를 읽는다:
//   KV_REST_API_URL / KV_REST_API_TOKEN   (또는 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)

const crypto = require("crypto");

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";

const TOKEN_TTL_SEC = 7776000; // 90일
const MAX_PAYLOAD_BYTES = 512 * 1024; // 512 KB
const ID_RE = /^[a-z0-9가-힣ㄱ-ㅎㅏ-ㅣ_-]{2,32}$/;

function sha256hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function normId(s) {
  return String(s == null ? "" : s).trim().toLowerCase();
}

function userKey(norm) {
  return "mejin:user:" + sha256hex(norm);
}

function tokenKey(token) {
  return "mejin:tok:" + sha256hex(token);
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

function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), String(salt), 32).toString("hex");
}

function verifyPassword(pw, salt, expectedHex) {
  try {
    const actual = crypto.scryptSync(String(pw), String(salt), 32);
    const expected = Buffer.from(String(expectedHex || ""), "hex");
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

async function issueToken(norm) {
  const token = crypto.randomBytes(32).toString("hex");
  await redis("SET", tokenKey(token), norm, "EX", TOKEN_TTL_SEC);
  return token;
}

async function loadUserByToken(token) {
  if (!token || typeof token !== "string") return null;
  const norm = await redis("GET", tokenKey(token));
  if (!norm) return null;
  const raw = await redis("GET", userKey(norm));
  if (!raw) return null;
  try {
    const user = typeof raw === "string" ? JSON.parse(raw) : raw;
    return user && user.normId ? user : null;
  } catch (_) {
    return null;
  }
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

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const configured = Boolean(REDIS_URL && REDIS_TOKEN);
  const method = String((req && req.method) || "GET").toUpperCase();

  if (method === "GET") {
    return res.status(200).json({ ok: true, configured });
  }
  if (method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "METHOD_NOT_ALLOWED" });
  }
  if (!configured) {
    return res.status(200).json({ ok: false, error: "NOT_CONFIGURED" });
  }

  const body = readBody(req);
  const action = String(body.action || "").trim();
  const idRaw = String(body.id == null ? "" : body.id).trim();
  const norm = normId(idRaw);
  const pw = body.pw == null ? "" : String(body.pw);

  try {
    if (action === "register") {
      if (!ID_RE.test(norm)) return res.status(200).json({ ok: false, error: "INVALID_ID" });
      if (pw.length < 4 || pw.length > 64) return res.status(200).json({ ok: false, error: "INVALID_PW" });

      const data = body.data && typeof body.data === "object" ? body.data : {};
      let serialized;
      try {
        serialized = JSON.stringify(data);
      } catch (_) {
        return res.status(200).json({ ok: false, error: "BAD_PAYLOAD" });
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
        return res.status(200).json({ ok: false, error: "PAYLOAD_TOO_LARGE" });
      }

      const salt = crypto.randomBytes(16).toString("hex");
      const now = new Date().toISOString();
      const user = {
        id: idRaw,
        normId: norm,
        salt,
        hash: hashPassword(pw, salt),
        data,
        createdAt: now,
        updatedAt: now,
      };

      // NX: 같은 아이디를 두 기기에서 동시에 만들 때도 하나만 성공한다.
      const created = await redis("SET", userKey(norm), JSON.stringify(user), "NX");
      if (!created) return res.status(200).json({ ok: false, error: "ID_TAKEN" });

      const token = await issueToken(norm);
      return res.status(200).json({ ok: true, id: user.id, token, updatedAt: now });
    }

    if (action === "login") {
      if (!norm || !pw) return res.status(200).json({ ok: false, error: "LOGIN_FAILED" });
      const raw = await redis("GET", userKey(norm));
      if (!raw) return res.status(200).json({ ok: false, error: "LOGIN_FAILED" });
      let user = null;
      try {
        user = typeof raw === "string" ? JSON.parse(raw) : raw;
      } catch (_) {
        user = null;
      }
      if (!user || !user.salt || !user.hash) return res.status(200).json({ ok: false, error: "LOGIN_FAILED" });
      if (!verifyPassword(pw, user.salt, user.hash)) {
        return res.status(200).json({ ok: false, error: "LOGIN_FAILED" });
      }
      const token = await issueToken(norm);
      return res.status(200).json({
        ok: true,
        id: user.id || idRaw,
        token,
        data: user.data && typeof user.data === "object" ? user.data : {},
        updatedAt: user.updatedAt || null,
      });
    }

    if (action === "pull") {
      const user = await loadUserByToken(body.token);
      if (!user) return res.status(200).json({ ok: false, error: "SESSION_EXPIRED" });
      return res.status(200).json({
        ok: true,
        id: user.id || user.normId,
        data: user.data && typeof user.data === "object" ? user.data : {},
        updatedAt: user.updatedAt || null,
      });
    }

    if (action === "save") {
      const user = await loadUserByToken(body.token);
      if (!user) return res.status(200).json({ ok: false, error: "SESSION_EXPIRED" });

      const data = body.data && typeof body.data === "object" ? body.data : null;
      if (!data) return res.status(200).json({ ok: false, error: "BAD_PAYLOAD" });

      let serialized;
      try {
        serialized = JSON.stringify(data);
      } catch (_) {
        return res.status(200).json({ ok: false, error: "BAD_PAYLOAD" });
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
        return res.status(200).json({ ok: false, error: "PAYLOAD_TOO_LARGE" });
      }

      const updatedAt = new Date().toISOString();
      user.data = data;
      user.updatedAt = updatedAt;
      await redis("SET", userKey(user.normId), JSON.stringify(user));
      return res.status(200).json({ ok: true, id: user.id || user.normId, updatedAt });
    }

    if (action === "logout") {
      const token = body.token;
      if (token && typeof token === "string") {
        try {
          await redis("DEL", tokenKey(token));
        } catch (_) {}
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: "BAD_ACTION" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
};
