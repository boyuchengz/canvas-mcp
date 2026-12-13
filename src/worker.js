import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, safeEqual } from "./app.js";
import { createCanvasClient } from "./canvas.js";
import { ConfigError, loadConfig } from "./config.js";
import { VERSION } from "./version.js";

const MCP_PATH = /^\/([^/]+)\/mcp$/;

const notFound = () => new Response("Not found", { status: 404 });

/**
 * Cloudflare Workers handler. Serves the same routes as the Node.js app
 * (src/app.js), reading configuration from the Worker's variables and secrets.
 */
export function createWorker({ fetchImpl, logger = console } = {}) {
	return {
		async fetch(request, env) {
			let config;
			try {
				config = loadConfig(env);
			} catch (err) {
				if (!(err instanceof ConfigError)) throw err;
				// The Node.js server refuses to start; a Worker can only refuse each request.
				logger.error(`canvas-mcp: invalid configuration\n${err.message}`);
				return new Response("invalid configuration", { status: 500 });
			}

			const { pathname } = new URL(request.url);

			// Liveness probe for hosting platforms; intentionally reveals nothing.
			if (pathname === "/healthz" && (request.method === "GET" || request.method === "HEAD")) {
				return new Response("ok");
			}

			const match = MCP_PATH.exec(pathname);
			if (!match || !safeEqual(match[1], config.secret)) return notFound();

			const canvas = createCanvasClient({
				baseUrl: config.baseUrl,
				token: config.token,
				userAgent: `canvas-mcp/${VERSION}`,
				fetchImpl,
			});

			// Stateless mode: a fresh server and transport per request, nothing kept between calls.
			const server = createMcpServer(canvas);
			const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });

			try {
				await server.connect(transport);
				return await transport.handleRequest(request);
			} catch (err) {
				logger.error("MCP request failed:", err);
				return Response.json({ error: "internal error" }, { status: 500 });
			}
		},
	};
}

export default createWorker();
