const crypto = require("node:crypto");

const TOKEN_TTL_SECONDS = 6 * 60 * 60;

function allowedOrigin() {
  return process.env.GD_ALLOWED_ORIGIN || "https://dicestack88.github.io";
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && origin !== allowedOrigin()) return false;

  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin());
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Range, If-Range, X-Requested-With");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges");
  res.setHeader("Cache-Control", "no-store");
  return true;
}

function secret() {
  const value = process.env.GD_PROXY_SECRET || "";
  if (value.length < 32) throw new Error("GD_PROXY_SECRET must contain at least 32 characters");
  return value;
}

function sign(value) {
  return crypto.createHmac("sha256", secret()).update(value).digest("base64url");
}

function issueToken() {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    sub: "dicestack-personal",
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
    nonce: crypto.randomBytes(12).toString("base64url")
  })).toString("base64url");
  return payload + "." + sign(payload);
}

function verifyToken(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(header);
  if (!match) return false;

  const parts = match[1].split(".");
  if (parts.length !== 2) return false;

  let expected;
  try {
    expected = Buffer.from(sign(parts[0]));
  } catch (_) {
    return false;
  }
  const supplied = Buffer.from(parts[1]);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return false;

  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return payload.sub === "dicestack-personal" &&
      Number.isInteger(payload.exp) &&
      payload.exp > Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

function checkPassword(candidate) {
  const configured = process.env.GD_PROXY_PASSWORD || "";
  if (!configured || typeof candidate !== "string") return false;
  const a = crypto.createHash("sha256").update(candidate).digest();
  const b = crypto.createHash("sha256").update(configured).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = { applyCors, issueToken, verifyToken, checkPassword };
