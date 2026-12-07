const https = require("node:https");
const { applyCors, verifyToken } = require("../lib/security");

const ALLOWED_ROOTS = ["boomlings.com", "newgrounds.com", "ngfiles.com"];
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 4;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 60;

// This is a per-function-instance safety limit. Vercel may run multiple instances.
const recentRequests = new Map();

function allowedHost(hostname) {
  const host = hostname.toLowerCase();
  return ALLOWED_ROOTS.some(root => host === root || host.endsWith("." + root));
}

function allowedTarget(target) {
  return target.protocol === "https:" &&
    allowedHost(target.hostname) &&
    (!target.port || target.port === "443") &&
    !target.username &&
    !target.password &&
    (!target.hostname.toLowerCase().endsWith("boomlings.com") || target.pathname.startsWith("/database/"));
}

function rateAllowed(req) {
  const tokenId = (req.headers.authorization || "").slice(-24);
  const now = Date.now();
  const recent = (recentRequests.get(tokenId) || []).filter(time => now - time < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) return false;
  recent.push(now);
  recentRequests.set(tokenId, recent);
  if (recentRequests.size > 500) {
    for (const [key, times] of recentRequests) {
      if (!times.some(time => now - time < RATE_WINDOW_MS)) recentRequests.delete(key);
    }
  }
  return true;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function upstreamRequest(target, method, body, incomingHeaders, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const headers = {
      "User-Agent": "GeometryDashWebport/1.0",
      "Accept": incomingHeaders.accept || "*/*",
      "Accept-Encoding": "identity"
    };
    for (const name of ["content-type", "range", "if-range"]) {
      if (incomingHeaders[name]) headers[name] = incomingHeaders[name];
    }
    if (method === "POST") {
      headers["Content-Type"] = incomingHeaders["content-type"] || "application/x-www-form-urlencoded";
      headers["Content-Length"] = String(body.length);
    }

    let settled = false;
    let total = 0;
    const chunks = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };

    const upstream = https.request(target, { method, headers }, response => {
      const status = response.statusCode || 502;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        if (redirectsLeft <= 0) return finish(new Error("Too many redirects"));
        let next;
        try { next = new URL(response.headers.location, target); }
        catch (_) { return finish(new Error("Invalid redirect")); }
        if (!allowedTarget(next)) return finish(new Error("Redirect target is not approved"));
        const nextMethod = status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
        return finish(null, {
          redirect: true,
          target: next,
          method: nextMethod,
          body: nextMethod === "GET" ? Buffer.alloc(0) : body
        });
      }

      response.on("data", chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          upstream.destroy(new Error("Upstream response too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => finish(null, {
        status,
        contentType: response.headers["content-type"] || "application/octet-stream",
        contentRange: response.headers["content-range"],
        acceptRanges: response.headers["accept-ranges"],
        body: Buffer.concat(chunks)
      }));
      response.on("error", error => finish(error));
    });

    const timer = setTimeout(() => upstream.destroy(new Error("Upstream timeout")), REQUEST_TIMEOUT_MS);
    upstream.on("error", error => finish(error));
    upstream.end(body.length ? body : undefined);
  }).then(result => result.redirect
    ? upstreamRequest(result.target, result.method, result.body, incomingHeaders, redirectsLeft - 1)
    : result);
}

module.exports = async function handler(req, res) {
  if (!applyCors(req, res)) return res.status(403).send("Origin not allowed");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).send("Method not allowed");
  if (!verifyToken(req)) return res.status(401).send("Authentication required");
  if (!rateAllowed(req)) return res.status(429).send("Personal proxy rate limit reached");

  const rawTarget = typeof req.query.url === "string" ? req.query.url : "";
  if (!rawTarget || rawTarget.length > 2048) return res.status(400).send("A valid target URL is required");

  let target;
  try { target = new URL(rawTarget); }
  catch (_) { return res.status(400).send("Invalid target URL"); }
  if (!allowedTarget(target)) return res.status(403).send("Target host or path is not approved");

  try {
    const body = req.method === "POST" ? await readBody(req) : Buffer.alloc(0);
    const upstream = await upstreamRequest(target, req.method, body, req.headers);
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", upstream.contentType);
    res.setHeader("Cache-Control", "no-store");
    if (upstream.contentRange) res.setHeader("Content-Range", upstream.contentRange);
    if (upstream.acceptRanges) res.setHeader("Accept-Ranges", upstream.acceptRanges);
    return res.send(upstream.body);
  } catch (error) {
    const tooLarge = /too large/i.test(error.message);
    const timeout = /timeout/i.test(error.message);
    console.warn("GD upstream request failed:", tooLarge ? "response/request limit" : timeout ? "timeout" : "upstream error");
    return res.status(tooLarge ? 413 : timeout ? 504 : 502).send(
      tooLarge ? "Request or response exceeded the configured size limit" :
      timeout ? "Upstream request timed out" : "Upstream request failed"
    );
  }
};


module.exports.config = { api: { bodyParser: false } };
