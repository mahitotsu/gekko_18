import { Hono } from "hono";
import type { Context } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer } from "./mcp.ts";
import type { Launcher, User } from "./mcp.ts";

/** リソースサーバーの名前は MCP の URL なので、scope は <URL>/manage になる */
export const scopeOf = (resource: string) => `${resource}/manage`;
export interface Options { issuer: string; verify: (token: string, resource: string) => Promise<User>; launcher: Launcher; html: string }

export function createApp({ issuer, verify, launcher, html }: Options): Hono {
  const app = new Hono();
  const originOf = (c: Context) => `https://${new URL(c.req.url).host}`;
  const resourceOf = (c: Context) => `${originOf(c)}/mcp`;

  app.get("/health", (c) => c.json({ ok: true }));
  // コネクタに入れる URL と resource を一致させる
  const metadata = (c: Context) => c.json({
    resource: resourceOf(c), authorization_servers: [issuer], scopes_supported: [scopeOf(resourceOf(c))], bearer_methods_supported: ["header"],
  });
  app.get("/.well-known/oauth-protected-resource", metadata);
  app.get("/.well-known/oauth-protected-resource/mcp", metadata);

  app.all("/mcp", async (c) => {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    let user: User | undefined;
    if (token) {
      user = await verify(token, resourceOf(c)).catch((e: unknown) => {
        console.log("token rejected:", e instanceof Error ? e.name : "unknown"); // トークンは書かない
        return undefined;
      });
    }
    if (!user) {
      return c.json({ error: "unauthorized" }, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${originOf(c)}/.well-known/oauth-protected-resource/mcp", scope="${scopeOf(resourceOf(c))}"`,
      });
    }
    if (c.req.method !== "POST") return c.json({ error: "method not allowed" }, 405, { Allow: "POST" });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await buildServer(user, launcher, html).connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  return app;
}
