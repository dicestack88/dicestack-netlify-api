# Dicestack private Geometry Dash proxy

This is a separate Vercel project. Set the Vercel project **Root Directory** to `vercel-gd-proxy`.

## Environment variables

Set these in Vercel Project Settings → Environment Variables:

- `GD_PROXY_PASSWORD`: a unique password used to unlock your personal webport session.
- `GD_PROXY_SECRET`: a random secret of at least 32 characters used to sign short-lived session tokens.
- `GD_ALLOWED_ORIGIN`: `https://dicestack88.github.io` (the default).

Do not put either secret in frontend JavaScript or commit them to GitHub. Redeploy after adding or changing environment variables.

## Endpoints

- `POST /api/auth` with JSON `{"password":"…"}` returns a signed six-hour bearer token.
- `GET|POST /api/gd?url=<encoded-https-url>` requires `Authorization: Bearer <token>`.

The proxy only forwards HTTPS requests to Boomlings database endpoints and Newgrounds/ngfiles hosts. Redirects are revalidated. TLS certificate verification remains enabled. Account requests are not sent through public third-party proxies.

The proxy has a conservative per-function-instance request limit. Serverless instances are independent, so this is a safety guard rather than a globally coordinated quota.

## Deploy

Import this repository into Vercel and set the Root Directory to `vercel-gd-proxy`. Add the environment variables above, then deploy. Keep the deployment URL private until the frontend authentication flow has been connected and tested.
