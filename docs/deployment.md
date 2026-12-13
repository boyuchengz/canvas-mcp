# Deployment

canvas-mcp is a plain Node.js HTTP server. Any host that runs Node.js 20.10+ and terminates HTTPS will work.

The server needs three environment variables (see [Configuration](../README.md#configuration)) and exposes two routes:

| Route | Purpose |
| --- | --- |
| `/<MCP_SECRET>/mcp` | MCP endpoint (Streamable HTTP, stateless) |
| `/healthz` | Health check, returns `200 ok` |

> **Always use HTTPS in production.** The secret is part of the URL path; over plain HTTP it is visible to anyone on the network.

## Railway

Railway builds the repository's [`Dockerfile`](../Dockerfile). The included [`railway.json`](../railway.json) sets the builder, start command, health check and restart policy.

**From the CLI**

```bash
npm i -g @railway/cli
railway login
railway init        # create a project
railway up          # upload and deploy
```

**From GitHub**

1. Fork this repository.
2. In Railway, choose **New Project → Deploy from GitHub repo** and select your fork.

Then for either method:

1. Open the service's **Variables** tab and add `CANVAS_BASE_URL`, `CANVAS_API_TOKEN` and `MCP_SECRET`.
2. Under **Settings → Networking**, click **Generate Domain**.
3. Your connector URL is `https://<generated-domain>/<MCP_SECRET>/mcp`.

## Render

1. **New → Web Service**, connect your fork.
2. Language **Node** (Render may preselect Docker because of the `Dockerfile`; either works), build command `npm ci`, start command `npm start`.
3. Add the environment variables.
4. Set the health check path to `/healthz`.

Free instances sleep when idle; the first request after a pause can take several seconds, which some MCP clients may report as a timeout. Retry once, or use a paid instance.

## Fly.io

```bash
fly launch --no-deploy      # detects the Dockerfile, generates fly.toml
fly secrets set CANVAS_BASE_URL=https://canvas.example.edu \
                CANVAS_API_TOKEN=... \
                MCP_SECRET=...
fly deploy
```

Make sure `internal_port` in `fly.toml` is `8080`, the port the `Dockerfile` listens on, and add an HTTP check against `/healthz` if you like.

## Cloudflare Workers

[`src/worker.js`](../src/worker.js) serves the same routes on the Workers runtime, and [`wrangler.toml`](../wrangler.toml) configures it.

From a clone of this repository:

```bash
npm ci                                  # Wrangler bundles from node_modules
npx wrangler@4 login
npx wrangler@4 deploy                   # prints https://canvas-mcp.<your-subdomain>.workers.dev
npx wrangler@4 secret put CANVAS_BASE_URL     # e.g. https://canvas.example.edu
npx wrangler@4 secret put CANVAS_API_TOKEN
npx wrangler@4 secret put MCP_SECRET
```

Each `secret put` prompts for the value and takes effect without a redeploy. Your connector URL is `https://canvas-mcp.<your-subdomain>.workers.dev/<MCP_SECRET>/mcp`. To use a different Worker name, change `name` in `wrangler.toml` before the first deploy.

A Worker can't refuse to start the way the Node.js server does. If a variable is missing or malformed, every request, including `/healthz`, returns `500 invalid configuration`; `npx wrangler@4 tail` shows which variable is wrong.

## Other hosting options

Any host that runs a container image works too. The repository's [`Dockerfile`](../Dockerfile) builds the server on Node.js 22 and listens on `PORT`, defaulting to 8080.

### Gagarin Cloud

[Gagarin Cloud](https://gagarin.cloud) builds the `Dockerfile` with its `gg` CLI and gives the service an HTTPS address. There is no free tier: new accounts get $5 of credit, an always-on `S` instance (the smallest size, enough for canvas-mcp) costs about $10 a month billed per minute, and the minimum top-up is $20. This entry was contributed by the people who build Gagarin ([#4](https://github.com/boyuchengz/canvas-mcp/issues/4)).

Install `gg` (`curl -fsSL https://gagarin.cloud/install.sh | sh`), run `gg login`, then from a clone of this repository:

```bash
gg init canvas-mcp

# Secrets live in resources and reach the server prefixed with the resource name:
# `canvas` provides CANVAS_BASE_URL and CANVAS_API_TOKEN, `mcp` provides MCP_SECRET.
printf 'BASE_URL=https://canvas.example.edu\nAPI_TOKEN=<your-canvas-token>\n' > .env.canvas
node -e "console.log('SECRET=' + require('crypto').randomBytes(24).toString('hex'))" > .env.mcp
gg resource add canvas-mcp/canvas external --env-file .env.canvas
gg resource add canvas-mcp/mcp external --env-file .env.mcp

gg ship canvas-mcp/server:8080 --deps canvas --deps mcp   # build the Dockerfile and run it
gg domain add canvas-mcp/server                            # prints https://server-<id>.apps.gagarin.cloud
gg status canvas-mcp                                       # shows when it is running
```

`.env.canvas` and `.env.mcp` are covered by `.gitignore` and `.dockerignore`; delete them once you've noted the secret. Your connector URL is `https://server-<id>.apps.gagarin.cloud/<MCP_SECRET>/mcp`.

To ship a new version, pull and repeat the `gg ship` line. To rotate a credential, `gg resource rotate canvas-mcp/mcp --set SECRET=<new-secret>` (or `canvas-mcp/canvas --set API_TOKEN=<new-token>`) restarts the server with the new value. `gg logs canvas-mcp/server` shows the startup line and any configuration errors.

## Your own server

```bash
git clone https://github.com/boyuchengz/canvas-mcp.git
cd canvas-mcp
npm ci --omit=dev
cp .env.example .env    # fill in values
node --env-file=.env src/server.js
```

Run it under a process manager (systemd, pm2) and put a reverse proxy with TLS in front of it. A minimal Caddy configuration:

```
canvas-mcp.example.com {
    reverse_proxy localhost:8080
}
```

If your proxy buffers responses, disable buffering for the MCP route so streamed responses are delivered promptly (for nginx, `proxy_buffering off;`).

## Local only

For clients on the same machine (e.g. Claude Code or Claude Desktop):

```bash
cp .env.example .env
npm run dev
```

The connector URL is `http://localhost:8080/<MCP_SECRET>/mcp`. Claude's web and mobile apps can't reach `localhost`; for those, deploy publicly or use a tunnel such as `cloudflared tunnel --url http://localhost:8080`.

## Rotating credentials

| What leaked | What to do |
| --- | --- |
| Connector URL | Set a new `MCP_SECRET`, redeploy, update the URL in your clients |
| Canvas token | Delete it in Canvas under **Account → Settings → Approved Integrations**, create a new one, update `CANVAS_API_TOKEN` |

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Service exits immediately with `invalid configuration` | A required variable is missing or malformed; the log lists which |
| Client says it can't connect / 404 | Wrong secret in the URL, or the path is missing `/mcp` |
| Every tool returns `Canvas API 401` | Token expired, was revoked, or `CANVAS_BASE_URL` points to the wrong instance |
| A specific tool returns `403` or `404` | That feature is disabled for students in the course (common for Files and Pages) |
| Results look incomplete | Lists are capped at 500 items per call; narrow the query (e.g. `bucket`, `search`, `course_id`) |
