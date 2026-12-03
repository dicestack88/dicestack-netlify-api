const ALLOWED_ORIGINS = new Set([
  "https://gd-webport.pages.dev"
]);

const ALLOWED_HOSTS = new Set([
  "www.boomlings.com",
  "boomlings.com"
]);

const UPSTREAM_TIMEOUT_MS = 12000;
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function json(statusCode, headers, payload) {
  return {
    statusCode,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(payload)
  };
}

exports.handler = async function (event) {
  const origin = event.headers?.origin || event.headers?.Origin || "";
  const allowedOrigin = origin ? ALLOWED_ORIGINS.has(origin) : true;

  const headers = {
    "Access-Control-Allow-Origin": origin && allowedOrigin
      ? origin
      : "https://gd-webport.pages.dev",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };

  if (!allowedOrigin) {
    return json(403, headers, { error: "Origin not allowed" });
  }

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  if (event.httpMethod !== "GET" && event.httpMethod !== "POST") {
    return json(405, { ...headers, Allow: "GET, POST, OPTIONS" }, {
      error: "Method not allowed"
    });
  }

  const targetValue = event.queryStringParameters?.url;
  if (!targetValue) {
    return json(400, headers, {
      error: "Missing url parameter"
    });
  }

  let target;
  try {
    target = new URL(targetValue);
  } catch {
    return json(400, headers, {
      error: "Invalid upstream URL"
    });
  }

  if (
    target.protocol !== "https:" ||
    !ALLOWED_HOSTS.has(target.hostname.toLowerCase()) ||
    (target.port && target.port !== "443") ||
    !target.pathname.startsWith("/database/")
  ) {
    return json(403, headers, {
      error: "Upstream destination is not allowlisted"
    });
  }

  let body;
  if (event.httpMethod === "POST") {
    const encodedBody = event.body || "";
    const estimatedBytes = event.isBase64Encoded
      ? Math.floor(encodedBody.length * 3 / 4)
      : Buffer.byteLength(encodedBody, "utf8");

    if (estimatedBytes > MAX_REQUEST_BODY_BYTES) {
      return json(413, headers, {
        error: "Request body is too large"
      });
    }

    body = event.isBase64Encoded
      ? Buffer.from(encodedBody, "base64")
      : encodedBody;
  }

  const upstreamHeaders = {};
  const incomingHeaders = event.headers || {};

  const contentType = incomingHeaders["content-type"] || incomingHeaders["Content-Type"];
  const accept = incomingHeaders.accept || incomingHeaders.Accept;
  const userAgent = incomingHeaders["user-agent"] || incomingHeaders["User-Agent"];

  if (contentType) upstreamHeaders["Content-Type"] = contentType;
  if (accept) upstreamHeaders.Accept = accept;
  if (userAgent) upstreamHeaders["User-Agent"] = userAgent;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(target.toString(), {
      method: event.httpMethod,
      headers: upstreamHeaders,
      body,
      redirect: "manual",
      signal: controller.signal
    });

    const responseBody = await upstream.text();
    const responseHeaders = {
      ...headers,
      "Content-Type": upstream.headers.get("content-type") ||
        "text/plain; charset=utf-8"
    };

    // Preserve the upstream status and body. In particular, do not disguise
    // Boomlings security responses as successful responses.
    return {
      statusCode: upstream.status,
      headers: responseHeaders,
      body: responseBody
    };
  } catch (error) {
    const timedOut = error?.name === "AbortError";
    console.error("GD proxy upstream request failed:", {
      host: target.hostname,
      path: target.pathname,
      timedOut
    });

    return json(502, headers, {
      error: timedOut
        ? "Boomlings request timed out"
        : "Boomlings is temporarily unreachable"
    });
  } finally {
    clearTimeout(timeout);
  }
};
