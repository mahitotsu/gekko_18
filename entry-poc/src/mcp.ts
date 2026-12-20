import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

export type Action = "prepare" | "status" | "terminate";
export interface EnvState { status: "none" | "starting" | "running" | "stopping"; launchedAt?: string; expiresAt?: string; created?: boolean }
export interface User { sub: string; name: string }
export type Launcher = (action: Action, sub: string) => Promise<EnvState>;

const TEXT: Record<EnvState["status"], string> = {
  none: "開発環境の VM はない。", starting: "開発環境の VM は起動処理中。",
  running: "開発環境の VM は動いている。", stopping: "開発環境の VM は終了処理中。",
};
const URI = "ui://gekko18-entry/view.html";

/** 対象はいつもサインインした本人の VM。どのツールも引数を持たない。 */
export function buildServer(user: User, launcher: Launcher, html: string): McpServer {
  const server = new McpServer({ name: "gekko18-entry", title: "gekko_18 開発環境", version: "0.1.0" }, {
    instructions: "サインインした開発者本人の、隔離された開発環境を準備し、状態を見る。検証中のため VM の起動までで、ブラウザの IDE にはまだつながらない。終了は、開発者がカードのボタンで行う。",
  });
  registerAppResource(server, URI, URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{ uri: URI, mimeType: RESOURCE_MIME_TYPE, text: html }],
  }));
  const add = (name: string, title: string, description: string, action: Action, viewOnly = false) =>
    registerAppTool(server, name, {
      title, description, inputSchema: {},
      annotations: { title, readOnlyHint: action === "status", destructiveHint: action === "terminate", idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: URI, ...(viewOnly ? { visibility: ["app"] as const } : {}) } },
    }, async (): Promise<CallToolResult> => {
      const s = await launcher(action, user.sub);
      const note = s.created === true ? "新しく起動した。" : s.created === false ? "すでにあるので、新しく起動しなかった。" : "";
      const expires = s.expiresAt && s.status !== "stopping" ? `自動終了の予定は ${s.expiresAt}。` : "";
      return { content: [{ type: "text", text: `${TEXT[s.status]}${note}${expires}` }], structuredContent: { ...s, user: user.name } };
    });
  add("prepare_environment", "開発環境を準備する", "本人の開発環境の VM を起動する。すでにあれば、新しく起動せず今の状態を返す。", "prepare");
  add("get_environment_status", "開発環境の状態を見る", "本人の開発環境の VM の状態と、自動終了の予定を返す。", "status");
  add("terminate_environment", "開発環境を終了する", "本人の開発環境の VM を終了する。カードのボタン専用。", "terminate", true);
  return server;
}
