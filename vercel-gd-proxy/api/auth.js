const { applyCors, issueToken, checkPassword } = require("../lib/security");

const attempts = new Map();
const AUTH_WINDOW_MS = 60 * 1000;
const AUTH_ATTEMPT_LIMIT = 8;

async function readJson(req, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function authRateAllowed(req) {
  const key = req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const recent = (attempts.get(key) || []).filter(time => now - time < AUTH_WINDOW_MS);
  if (recent.length >= AUTH_ATTEMPT_LIMIT) return false;
  recent.push(now);
  attempts.set(key, recent);
  return true;
}

module.exports = async function handler(req, res) {
  if (!applyCors(req, res)) return res.status(403).json({ error: "Origin not allowed" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!authRateAllowed(req)) return res.status(429).json({ error: "Too many login attempts. Try again in one minute." });

  try {
    const body = await readJson(req);
    if (!checkPassword(body.password)) {
      return res.status(401).json({ error: "Incorrect password" });
    }
    return res.status(200).json({
      token: issueToken(),
      expiresIn: 6 * 60 * 60
    });
  } catch (error) {
    const status = error.message === "Request too large" ? 413 : 400;
    return res.status(status).json({ error: status === 413 ? "Request too large" : "Invalid request" });
  }
};

module.exports.config = { api: { bodyParser: false } };
