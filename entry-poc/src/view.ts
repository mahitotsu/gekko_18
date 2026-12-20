import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { EnvState } from "./mcp.ts";

type Data = EnvState & { user: string };
const LABEL: Record<EnvState["status"], string> = { none: "環境はありません", starting: "起動処理中です", running: "VM は動いています", stopping: "終了処理中です" };
const root = document.getElementById("root")!;
const app = new App({ name: "gekko18-entry-view", version: "0.1.0" });
let timer: ReturnType<typeof setTimeout> | undefined;

const el = (tag: string, text = "", cls = "") => { const e = document.createElement(tag); e.textContent = text; e.className = cls; return e; };
const time = (iso: string) => new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

async function call(name: string): Promise<Data> {
  const r = await app.callServerTool({ name, arguments: {} });
  if (r.isError || !r.structuredContent) throw new Error("failed");
  return r.structuredContent as unknown as Data;
}
/** 今の状態を取り直す。失敗したら、分かっている状態を見せたままにする */
const refresh = (last: Data) => call("get_environment_status").then(show, () => show(last, "状態を取り直せませんでした。"));

function show(d: Data, error = ""): void {
  clearTimeout(timer);
  const rows = el("dl");
  const row = (k: string, v: string) => { const r = el("div"); r.append(el("dt", k), el("dd", v)); rows.append(r); };
  row("開発者", d.user);
  if (d.status !== "none" && d.launchedAt && d.expiresAt) {
    row("起動", `${time(d.launchedAt)}（${Math.max(0, Math.floor((Date.now() - Date.parse(d.launchedAt)) / 60000))} 分前）`);
    if (d.status !== "stopping") row("自動終了", time(d.expiresAt));
  }
  const head = el("header");
  head.append(el("b", "gekko_18 開発環境"), el("span", LABEL[d.status], `state ${d.status}`));
  root.replaceChildren(head, rows);
  if (d.status === "running") {
    root.append(el("p", "ブラウザの IDE には、次の PoC で接続します。", "sub"));
    const b = el("button", "環境を終了する") as HTMLButtonElement;
    b.onclick = async () => {
      // 1 回目は確かめるだけ。2 回目で終了する
      if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "もう一度押すと、VM を消します"; return; }
      b.disabled = true;
      try { show(await call("terminate_environment")); } catch { show(d, "終了できませんでした。"); }
    };
    root.append(b);
  }
  if (error) root.append(el("p", error, "ng"));
  if (!error && (d.status === "starting" || d.status === "stopping")) timer = setTimeout(() => void refresh(d), 3000);
}

const applyHost = () => {
  const c = app.getHostContext();
  if (c?.theme) applyDocumentTheme(c.theme);
  if (c?.styles?.variables) applyHostStyleVariables(c.styles.variables);
};
app.addEventListener("toolresult", (r) => {
  const d = r.structuredContent as unknown as Data | undefined;
  if (r.isError || !d) { root.textContent = "環境の状態を取得できませんでした。"; return; }
  show(d);
  // 会話を開き直すと古い結果がもう一度届くので、今の状態を取り直す
  void refresh(d);
});
app.addEventListener("hostcontextchanged", applyHost);
app.onteardown = async () => { clearTimeout(timer); return {}; };
void app.connect().then(applyHost);
