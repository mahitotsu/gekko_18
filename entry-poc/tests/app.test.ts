import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import type { Action, EnvState } from "../src/mcp.ts";

const calls: [Action, string][] = [];
const app = createApp({
  issuer: "https://issuer.example", html: "<p>view</p>",
  verify: async (t) => { if (t !== "good") throw new Error("bad"); return { sub: "sub-a", name: "dev-a" }; },
  launcher: async (action, sub): Promise<EnvState> => { calls.push([action, sub]); return { status: "starting", created: true }; },
});
const post = (method: string, params: object, token = "good") => app.request("https://host.example/mcp", {
  method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
});

test("トークンがないか無効なら 401 と案内を返し、起動しない", async () => {
  for (const r of [await app.request("https://host.example/mcp", { method: "POST" }), await post("tools/call", { name: "prepare_environment", arguments: {} }, "bad")]) {
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/host\.example\/\.well-known\/oauth-protected-resource\/mcp", scope="https:\/\/host\.example\/mcp\/manage"/);
  }
  assert.equal(calls.length, 0);
});
test("resource は、コネクタに入れる URL と一致する", async () => {
  const m: any = await (await app.request("https://host.example/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(m.resource, "https://host.example/mcp");
  assert.deepEqual(m.authorization_servers, ["https://issuer.example"]);
});
test("終了のツールだけが画面専用で、どのツールも引数を持たない", async () => {
  const { result }: any = await (await post("tools/list", {})).json();
  assert.deepEqual(result.tools.map((t: any) => [t.name, t._meta.ui.visibility ?? null, Object.keys(t.inputSchema.properties ?? {})]), [
    ["prepare_environment", null, []], ["get_environment_status", null, []], ["terminate_environment", ["app"], []]]);
});
test("引数で別の sub を渡しても、トークンの sub で起動する", async () => {
  const { result }: any = await (await post("tools/call", { name: "prepare_environment", arguments: { sub: "sub-b" } })).json();
  assert.equal(result.structuredContent.user, "dev-a");
  assert.deepEqual(calls, [["prepare", "sub-a"]]);
});
