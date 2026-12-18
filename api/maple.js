// Vercel serverless function for Nexon Open API character lookup.
// The API key is read ONLY from the Vercel environment variable NEXON_API_KEY.
// Never hardcode a key in this public repository.

const NEXON_API_BASE = "https://open.api.nexon.com/maplestory/v1";
const NEXON_IMAGE_PREFIX = "https://open.api.nexon.com/static/maplestory/character/";
const IMAGE_PATH_RE = /^look\/[A-Za-z0-9]+(\?[A-Za-z0-9=&._-]+)?$/;

function nexonErrorCode(status) {
  if (status === 400) return "CHARACTER_NOT_FOUND";
  if (status === 401 || status === 403) return "INVALID_API_KEY";
  if (status === 429) return "RATE_LIMITED";
  return "UPSTREAM_ERROR";
}

async function fetchJson(url, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, {
      headers: { "x-nxopen-api-key": apiKey, accept: "application/json" },
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await res.json();
    } catch (_) {}
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  const q = (req && req.query) || {};

  // Character image proxy (Nexon static images are public; keeps the
  // mini-app / file previews working and avoids hotlinking issues).
  if (q.img) {
    const imgRef = String(q.img).trim();
    let imgUrl;
    if (imgRef.startsWith("https://") || imgRef.startsWith("http://")) {
      let parsed;
      try {
        parsed = new URL(imgRef);
      } catch (_) {
        return res.status(400).json({ ok: false, error: "BAD_IMAGE_URL" });
      }
      if (parsed.protocol !== "https:" || parsed.hostname !== "open.api.nexon.com") {
        return res.status(400).json({ ok: false, error: "BAD_IMAGE_URL" });
      }
      imgUrl = parsed.toString();
    } else {
      if (!IMAGE_PATH_RE.test(imgRef)) {
        return res.status(400).json({ ok: false, error: "BAD_IMAGE_URL" });
      }
      imgUrl = NEXON_IMAGE_PREFIX + imgRef;
    }
    try {
      const r = await fetch(imgUrl);
      if (!r.ok) return res.status(r.status).end();
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader("Content-Type", r.headers.get("content-type") || "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.status(200).send(buf);
    } catch (_) {
      return res.status(502).json({ ok: false, error: "UPSTREAM_ERROR" });
    }
  }

  res.setHeader("Cache-Control", "no-store");

  const apiKey = (process.env.NEXON_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(200).json({ ok: false, error: "NEXON_API_KEY_NOT_SET" });
  }

  const name = String(q.name || q.character_name || "").trim();
  if (!name) {
    return res.status(400).json({ ok: false, error: "NAME_REQUIRED" });
  }

  try {
    const idRes = await fetchJson(
      `${NEXON_API_BASE}/id?character_name=${encodeURIComponent(name)}`,
      apiKey
    );
    if (idRes.status !== 200) {
      return res.status(200).json({ ok: false, error: nexonErrorCode(idRes.status) });
    }
    const ocid = idRes.body && idRes.body.ocid;
    if (!ocid) {
      return res.status(200).json({ ok: false, error: "CHARACTER_NOT_FOUND" });
    }

    const basicRes = await fetchJson(
      `${NEXON_API_BASE}/character/basic?ocid=${encodeURIComponent(ocid)}`,
      apiKey
    );
    if (basicRes.status !== 200) {
      return res.status(200).json({ ok: false, error: nexonErrorCode(basicRes.status) });
    }
    const b = basicRes.body || {};
    return res.status(200).json({
      ok: true,
      character: {
        ocid,
        name: b.character_name || name,
        level: b.character_level ?? null,
        job: b.character_class || "",
        world: b.world_name || "",
        guild: b.character_guild_name || "",
        image: b.character_image || "",
      },
    });
  } catch (_) {
    return res.status(200).json({ ok: false, error: "UPSTREAM_ERROR" });
  }
};
