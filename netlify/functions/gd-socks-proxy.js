const https = require("node:https");
const dns = require("node:dns").promises;
const { SocksProxyAgent } = require("socks-proxy-agent");

const ALLOWED_ORIGIN = "https://dicestack88.github.io";
const ALLOWED_ROOTS = ["boomlings.com", "newgrounds.com", "ngfiles.com"];
const MAX_REDIRECTS = 4;
const MAX_ATTEMPTS = 8;
const ATTEMPT_TIMEOUT_MS = 850;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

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
let dynamicProxyCache = { expires: 0, proxies: [] };
const dnsCache = new Map();

async function resolvePinnedIPv4(hostname) {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expires > Date.now()) return cached.address;

  const addresses = await dns.resolve4(hostname);
  if (!addresses.length) throw new Error(`No IPv4 address found for ${hostname}`);

  const address = addresses[Math.floor(Math.random() * addresses.length)];
  dnsCache.set(hostname, { address, expires: Date.now() + 5 * 60 * 1000 });
  return address;
}

function isAllowedHost(hostname) {
  const host = hostname.toLowerCase();
  return ALLOWED_ROOTS.some(root => host === root || host.endsWith("." + root));
}

function parseProxyList(raw) {
  return raw.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(line))
    .map(line => {
      const [host, portText] = line.split(":");
      const port = Number(portText);
      return port > 0 && port <= 65535 ? { host, port } : null;
    }).filter(Boolean);
}
async function getProxyList() {
  if (dynamicProxyCache.expires > Date.now() && dynamicProxyCache.proxies.length) return dynamicProxyCache.proxies;
  try {
    const listUrl = new URL("https://raw.githubusercontent.com/CallocGD/Boomlings-Proxy-list/main/socks5.txt");
    const result = await requestUpstream(listUrl, "GET", Buffer.alloc(0), { accept: "text/plain" }, null, 3500, 256 * 1024, 0);
    if (result.statusCode === 200) {
      const parsed = parseProxyList(result.body.toString("utf8"));
      if (parsed.length) {
        dynamicProxyCache = { expires: Date.now() + 60 * 60 * 1000, proxies: parsed };
        return parsed;
      }
    }
  } catch (error) {
    console.warn("SOCKS5 list refresh failed:", error.code || error.message);
  }
  return SOCKS5_PROXIES;
}

function shuffled(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, Range",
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

async function requestUpstream(target, method, body, requestHeaders, proxy = null, timeoutMs = ATTEMPT_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, redirectsLeft = MAX_REDIRECTS) {
  // Match LegacyGDProxy's CURLOPT_RESOLVE behavior for direct HTTPS requests.
  // The URL hostname remains unchanged, so TLS SNI and certificate validation
  // still use the official hostname while the socket connects to this IP.
  const pinnedAddress = proxy ? null : await resolvePinnedIPv4(target.hostname);

  return new Promise((resolve, reject) => {
    const agent = proxy ? new SocksProxyAgent(`socks5h://${proxy.host}:${proxy.port}`) : undefined;
    let settled = false, responseBytes = 0;
    const chunks = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (agent) agent.destroy();
      if (error) reject(error); else resolve(result);
    };
    // LegacyGDProxy suppresses User-Agent, Accept, Accept-Encoding and Expect.
    // Node does not add these headers automatically, so leave them absent.
    // Preserve the official hostname explicitly, as the PHP proxy does.
    const headers = { Host: target.host };
    for (const name of ["content-type", "range", "if-range"]) if (requestHeaders[name]) headers[name] = requestHeaders[name];
    // Match the working PHP reference: POST bodies are form-encoded.
    // Geometry Dash may omit this header when issuing its XHR request.
    if (method === "POST") {
      headers["Content-Type"] = requestHeaders["content-type"] || "application/x-www-form-urlencoded";
      headers["Content-Length"] = String(body.length);
    }
    const lookup = pinnedAddress
      ? (hostname, options, callback) => {
          if (typeof options === "function") callback = options;
          callback(null, pinnedAddress, 4);
        }
      : undefined;
    const req = https.request(target, { method, agent, headers, ...(lookup ? { lookup } : {}) }, res => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const next = new URL(res.headers.location, target);
        if (next.protocol !== "https:" || !isAllowedHost(next.hostname)) {
          finish(new Error("Redirect target is outside the approved GD/Newgrounds hosts")); return;
        }
        const nextMethod = res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === "POST") ? "GET" : method;
        finish(null, { redirect: true, target: next, method: nextMethod, body: nextMethod === "GET" ? Buffer.alloc(0) : body });
        return;
      }
      res.on("data", chunk => {
        responseBytes += chunk.length;
        if (responseBytes > maxBytes) { req.destroy(new Error("Upstream response exceeded the size limit")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => finish(null, {
        statusCode: res.statusCode || 502,
        contentType: res.headers["content-type"] || "application/octet-stream",
        headers: {
          "content-range": res.headers["content-range"],
          "accept-ranges": res.headers["accept-ranges"]
        },
        body: Buffer.concat(chunks)
      }));
      res.on("error", error => finish(error));
    });
    const timer = setTimeout(() => req.destroy(new Error("Upstream connection timed out")), timeoutMs);
    req.on("error", error => finish(error));
    req.end(body.length ? body : undefined);
  }).then(result => result.redirect
    ? requestUpstream(result.target, result.method, result.body, requestHeaders, proxy, timeoutMs, maxBytes, redirectsLeft - 1)
    : result);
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
    !isAllowedHost(target.hostname) ||
    target.port && target.port !== "443" ||
    (target.hostname.toLowerCase().endsWith("boomlings.com") && !target.pathname.startsWith("/database/")) ||
    target.username ||
    target.password
  ) {
    return response(403, "Only approved official Geometry Dash and Newgrounds hosts are allowed.");
  }

  const body = getRequestBody(event);
  if (body.length > MAX_REQUEST_BYTES) {
    return response(413, "Request body is too large.");
  }
  const requestHeaders = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));

  // Account/login requests use a direct, certificate-verified HTTPS connection
  // to Boomlings only. They are never sent through public SOCKS5 proxies.
  if (hasAccountCredentials(target, body)) {
    if (!target.hostname.toLowerCase().endsWith("boomlings.com") || !target.pathname.startsWith("/database/")) {
      return response(403, "Account requests are restricted to the official Boomlings database API.");
    }
    try {
      const upstream = await requestUpstream(target, event.httpMethod, body, requestHeaders, null, 5000, 1024 * 1024);
      return {
        statusCode: upstream.statusCode,
        headers: {
          "Content-Type": upstream.contentType,
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
          "Access-Control-Expose-Headers": "X-GD-Proxy-Route",
          "Vary": "Origin",
          "X-GD-Proxy-Route": "direct-account"
        },
        isBase64Encoded: !/^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType),
        body: /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType) ? upstream.body.toString("utf8") : upstream.body.toString("base64")
      };
    } catch (error) {
      console.error("Direct Boomlings account request failed:", error.code || "UNKNOWN", error.message);
      return response(502, "Direct secure connection to the official Boomlings account API failed. Account requests are never sent through public proxies.");
    }
  }

  let lastError = null;

  // Match the reference implementation's order: try the direct HTTPS route first.
  try {
    const upstream = await requestUpstream(target, event.httpMethod, body, requestHeaders, null, 2500);
    if (![200, 206].includes(upstream.statusCode) || !upstream.body.length) {
      // Log only the method and path (never query values or request/response bodies).
      console.warn(
        `Geometry Dash direct HTTP response: ${event.httpMethod} ${target.hostname}${target.pathname} -> ${upstream.statusCode}; content-type=${upstream.contentType}; bytes=${upstream.body.length}`
      );
      throw new Error(`Direct route returned HTTP ${upstream.statusCode} with an empty or unsuccessful response`);
    }
    return {
      statusCode: upstream.statusCode,
      headers: {
        "Content-Type": upstream.contentType,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, Range",
        "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, X-GD-Proxy-Route, X-GD-Proxy-Index",
        "Vary": "Origin",
        "X-GD-Proxy-Route": "direct",
        ...(upstream.headers["content-range"] ? { "Content-Range": upstream.headers["content-range"] } : {}),
        ...(upstream.headers["accept-ranges"] ? { "Accept-Ranges": upstream.headers["accept-ranges"] } : {})
      },
      isBase64Encoded: !/^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType),
      body: /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType) ? upstream.body.toString("utf8") : upstream.body.toString("base64")
    };
  } catch (error) {
    lastError = error;
    console.warn(`Geometry Dash direct connection failed: ${error.code || "UNKNOWN"}: ${error.message}`);
  }

  // If direct access fails, rotate through up to eight SOCKS5 backups.
  const proxies = shuffled(await getProxyList());
  const start = proxyCursor % Math.max(proxies.length, 1);
  proxyCursor = (proxyCursor + MAX_ATTEMPTS) % Math.max(proxies.length, 1);

  for (let attempt = 0; attempt < Math.min(MAX_ATTEMPTS, proxies.length); attempt++) {
    const index = (start + attempt) % proxies.length;
    const proxy = proxies[index];

    try {
      const upstream = await requestUpstream(target, event.httpMethod, body, requestHeaders, proxy, 2600);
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
          "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, Range",
          "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, X-GD-Proxy-Route, X-GD-Proxy-Index",
          "Vary": "Origin",
          "X-GD-Proxy-Route": "socks5",
          "X-GD-Proxy-Index": String(index + 1),
          ...(upstream.headers["content-range"] ? { "Content-Range": upstream.headers["content-range"] } : {}),
          ...(upstream.headers["accept-ranges"] ? { "Accept-Ranges": upstream.headers["accept-ranges"] } : {})
        },
        isBase64Encoded: !/^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType),
        body: /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/i.test(upstream.contentType) ? upstream.body.toString("utf8") : upstream.body.toString("base64")
      };
    } catch (error) {
      lastError = error;
      console.warn(`Geometry Dash SOCKS5 backup ${index + 1} failed: ${error.code || "UNKNOWN"}: ${error.message}`);
    }
  }

  console.error("All direct and SOCKS5 attempts failed:", lastError?.code || "UNKNOWN", lastError?.message || "Unknown error");
  return response(502, "Direct connection and all attempted SOCKS5 backups failed. Check function logs for the exact TLS or network error.");
};
