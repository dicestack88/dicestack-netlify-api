const https = require("node:https");
const { SocksProxyAgent } = require("socks-proxy-agent");

const ALLOWED_ORIGIN = "https://dicestack88.github.io";
const ALLOWED_HOSTS = new Set(["www.boomlings.com"]);
const MAX_ATTEMPTS = 8;
const ATTEMPT_TIMEOUT_MS = 850;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

// SOCKS5 backups supplied by the project owner.
// Keep these server-side: browser JavaScript cannot open SOCKS5 connections.
const SOCKS5_PROXIES = [
  ["174.64.199.79", 4145],
  ["68.71.254.6", 4145],
  ["68.71.247.130", 4145],
  ["142.54.228.193", 4145],
  ["142.54.226.214", 4145],
  ["104.37.135.145", 4145],
  ["181.214.39.73", 5719],
  ["174.64.199.82", 4145],
  ["109.245.231.73", 8192],
  ["5.133.219.4", 63434],
  ["115.127.83.142", 1088],
  ["142.54.231.38", 4145],
  ["194.87.69.136", 8989],
  ["142.54.232.6", 4145],
  ["142.54.236.97", 4145],
  ["199.102.106.94", 4145],
  ["66.42.224.229", 41679],
  ["142.54.239.1", 4145],
  ["103.54.57.117", 50460],
  ["199.102.107.145", 4145],
  ["142.54.229.249", 4145],
  ["69.61.200.104", 36181],
  ["199.102.105.242", 4145],
  ["205.185.120.241", 5556],
  ["68.71.249.153", 48606],
  ["72.49.49.11", 31034],
  ["199.102.104.70", 4145],
  ["115.127.62.50", 1088],
  ["142.54.235.9", 4145],
  ["142.54.237.34", 4145],
  ["85.143.254.38", 1080]
].map(([host, port]) => ({ host, port }));

let proxyCursor = Math.floor(Date.now() / 1000) % SOCKS5_PROXIES.length;

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
      "Vary": "Origin"
    },
    body
  };
}

function getRequestBody(event) {
  if (!event.body) return Buffer.alloc(0);
  return Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
}

function hasAccountCredentials(target, body) {
  if (/GJAccount|Login|Register|BackupGJ|SyncGJAccount|UpdateGJAccount/i.test(target.pathname)) {
    return true;
  }

  const query = target.search || "";
  const text = body.toString("utf8");
  const credentialPattern = /(?:^|[&?{"\s,])(?:gjp2?|password|accountid|email|token)\s*[:=]/i;
  return credentialPattern.test(query) || credentialPattern.test(text);
}

function requestUpstream(target, method, body, requestHeaders, proxy = null) {
  return new Promise((resolve, reject) => {
    // Direct requests use Node's normal HTTPS agent; backups use SOCKS5.
    // TLS certificate verification stays enabled in both cases.
    const agent = proxy
      ? new SocksProxyAgent(`socks5h://${proxy.host}:${proxy.port}`)
      : undefined;
    let settled = false;
    let responseBytes = 0;
    const chunks = [];

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (agent) agent.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    const headers = {
      "Accept": requestHeaders.accept || "*/*",
      "User-Agent": "",
      "Accept-Encoding": "identity"
    };
    if (requestHeaders["content-type"]) headers["Content-Type"] = requestHeaders["content-type"];
    if (method === "POST") headers["Content-Length"] = String(body.length);

    const req = https.request(target, { method, agent, headers }, (res) => {
      res.on("data", (chunk) => {
        responseBytes += chunk.length;
        if (responseBytes > MAX_RESPONSE_BYTES) {
          req.destroy(new Error("Upstream response exceeded the size limit"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => finish(null, {
        statusCode: res.statusCode || 502,
        contentType: res.headers["content-type"] || "text/plain; charset=utf-8",
        body: Buffer.concat(chunks).toString("utf8")
      }));
      res.on("error", (error) => finish(error));
    });

    const timer = setTimeout(() => {
      req.destroy(new Error("Upstream connection timed out"));
    }, ATTEMPT_TIMEOUT_MS);

    req.on("error", (error) => finish(error));
    req.end(body.length ? body : undefined);
  });
}

exports.handler = async function (event) {
  const origin = event.headers?.origin || event.headers?.Origin || "";

  if (origin && origin !== ALLOWED_ORIGIN) {
    return response(403, "Origin not allowed.");
  }
  if (event.httpMethod === "OPTIONS") {
    return response(204, "");
  }
  if (event.httpMethod !== "GET" && event.httpMethod !== "POST") {
    return response(405, "Method not allowed.");
  }

  const rawTarget = event.queryStringParameters?.url;
  if (!rawTarget || rawTarget.length > 2048) {
    return response(400, "A valid Geometry Dash target URL is required.");
  }

  let target;
  try {
    target = new URL(rawTarget);
  } catch (_) {
    return response(400, "Invalid target URL.");
  }

  if (
    target.protocol !== "https:" ||
    !ALLOWED_HOSTS.has(target.hostname.toLowerCase()) ||
    target.port && target.port !== "443" ||
    !target.pathname.startsWith("/database/") ||
    target.username ||
    target.password
  ) {
    return response(403, "Only the official Geometry Dash database API is allowed.");
  }

  const body = getRequestBody(event);
  if (body.length > MAX_REQUEST_BYTES) {
    return response(413, "Request body is too large.");
  }
  if (hasAccountCredentials(target, body)) {
    return response(403, "Account credentials and login requests are not sent through SOCKS5 backups.");
  }

  const requestHeaders = event.headers || {};
  let lastError = null;

  // Match the reference implementation's order: try the direct HTTPS route first.
  try {
    const upstream = await requestUpstream(target, event.httpMethod, body, requestHeaders);
    if (upstream.statusCode !== 200 || !upstream.body) {
      throw new Error(`Direct route returned HTTP ${upstream.statusCode} with an empty or unsuccessful response`);
    }
    return {
      statusCode: upstream.statusCode,
      headers: {
        "Content-Type": upstream.contentType,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
        "Vary": "Origin",
        "X-GD-Proxy-Route": "direct"
      },
      body: upstream.body
    };
  } catch (error) {
    lastError = error;
    console.warn(`Geometry Dash direct connection failed: ${error.code || "UNKNOWN"}: ${error.message}`);
  }

  // If direct access fails, rotate through up to eight SOCKS5 backups.
  const start = proxyCursor;
  proxyCursor = (proxyCursor + MAX_ATTEMPTS) % SOCKS5_PROXIES.length;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const index = (start + attempt) % SOCKS5_PROXIES.length;
    const proxy = SOCKS5_PROXIES[index];

    try {
      const upstream = await requestUpstream(target, event.httpMethod, body, requestHeaders, proxy);
      if (upstream.statusCode !== 200 || !upstream.body) {
        throw new Error(`Upstream returned HTTP ${upstream.statusCode} with an empty or unsuccessful response`);
      }
      return {
        statusCode: upstream.statusCode,
        headers: {
          "Content-Type": upstream.contentType,
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
          "Vary": "Origin",
          "X-GD-Proxy-Route": "socks5",
          "X-GD-Proxy-Index": String(index + 1)
        },
        body: upstream.body
      };
    } catch (error) {
      lastError = error;
      console.warn(`Geometry Dash SOCKS5 backup ${index + 1} failed: ${error.code || "UNKNOWN"}: ${error.message}`);
    }
  }

  console.error("All direct and SOCKS5 attempts failed:", lastError?.code || "UNKNOWN", lastError?.message || "Unknown error");
  return response(502, "Direct connection and all attempted SOCKS5 backups failed. Check function logs for the exact TLS or network error.");
};
