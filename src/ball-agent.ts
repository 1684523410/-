// 灵桥小球 agent: headless bridge driven by LingoBall.exe over stdio (JSON lines).
// stdout events: {t:"status",s,detail} {t:"url",url} {t:"log",m} {t:"approve",id,kind,summary} {t:"progress",m} {t:"error",m}
// stdin commands: {t:"approve",id,ok[,minutes,write|control]} {t:"desk",id,ok,data|err} {t:"revokeWindows"} {t:"stop"}
// also stdout {t:"desk",id,op,args} asks the exe to list/capture/operate windows
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { spawn } from "node:child_process";
import { Bridge } from "./core";
import { Tunnel } from "./tunnel";
import { Ngrok } from "./ngrok";
import { Desktop } from "./desktop";

const send = (o: any) => process.stdout.write(JSON.stringify(o) + "\n");
const log = (m: string) => send({ t: "log", m });

const cfgPath = process.argv[2];
const c = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
const dataDir: string = c.dataDir || path.dirname(cfgPath);

let seq = 0;
const pending = new Map<number, (m: any) => void>();
let desktop: Desktop | undefined;
let tunnel: Tunnel | undefined, ngrok: Ngrok | undefined, bridge: Bridge | undefined;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  if (m.t === "approve" || m.t === "desk") { pending.get(m.id)?.(m); pending.delete(m.id); }
  if (m.t === "revokeWindows") desktop?.revokeAll();
  if (m.t === "stop") shutdown();
});
process.stdin.on("end", shutdown);

async function shutdown() {
  try { tunnel?.stop(); } catch {}
  try { ngrok?.stop(); } catch {}
  try { await bridge?.stop(); } catch {}
  process.exit(0);
}

async function main() {
  if (!c.root || !fs.existsSync(c.root)) throw new Error("工作文件夹不存在，请右键小球 → 选择工作文件夹");
  send({ t: "status", s: "starting", detail: "正在启动本地服务" });
  if (c.allowScreen) desktop = new Desktop({
    log,
    progress: (m) => send({ t: "progress", m }),
    desktop: (op, args) => new Promise((ok, no) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); no(new Error("小球没有响应（窗口操作超时）")); }, 30_000);
      pending.set(id, (m) => { clearTimeout(timer); m.ok ? ok(m.data) : no(new Error(m.err || "窗口操作失败")); });
      send({ t: "desk", id, op, args });
    }),
    approveWindow: (r) => new Promise((ok) => {
      const id = ++seq;
      pending.set(id, (m) => ok({ ok: !!m.ok, minutes: typeof m.minutes === "number" ? m.minutes : r.minutes, control: typeof m.control === "boolean" ? m.control : r.control }));
      send({ t: "approve", id, kind: "window", ...r });
    }),
  }, path.join(dataDir, "window-grants.json"));
  bridge = new Bridge({
    root: c.root, port: c.port || 3917, token: c.token,
    allowWrite: c.allowWrite !== false, allowCommand: c.allowCommand !== false,
    approveWrite: !!c.approveWrite, approveCommand: c.approveCommand !== false,
    commandTimeoutSec: c.commandTimeoutSec || 120,
    grantsFile: path.join(dataDir, "grants.json"),
    desktop,
    host: {
      log,
      approve: (kind, summary) => new Promise((ok) => { const id = ++seq; pending.set(id, (m) => ok(!!m.ok)); send({ t: "approve", id, kind, summary }); }),
      approveGrant: (r) => new Promise((ok) => {
        const id = ++seq;
        pending.set(id, (m) => ok({ ok: !!m.ok, minutes: typeof m.minutes === "number" ? m.minutes : r.minutes, write: typeof m.write === "boolean" ? m.write : r.write }));
        send({ t: "approve", id, kind: "grant", summary: r.summary, path: r.path, minutes: r.minutes, write: r.write, reason: r.reason, canWrite: c.allowWrite !== false });
      }),
      openFile: async (abs) => { spawn("explorer.exe", [abs], { detached: true, windowsHide: false }).unref(); },
      progress: (m) => send({ t: "progress", m }),
    },
  });
  await bridge.start();
  const port = c.port || 3917;
  let base: string;
  if (c.tunnel === "cloudflare") {
    tunnel = new Tunnel(dataDir, log);
    send({ t: "status", s: "starting", detail: "准备 cloudflared（首次需下载）" });
    const bin = await tunnel.ensureBinary(c.cloudflaredPath || "", c.downloadMirror || "", (p) => send({ t: "status", s: "starting", detail: `下载 cloudflared ${p}%` }));
    send({ t: "status", s: "starting", detail: "正在建立 Cloudflare 隧道" });
    base = await tunnel.start(bin, port);
  } else if (c.tunnel === "ngrok") {
    if (!c.ngrokAuthtoken) throw new Error("还没设置 ngrok Authtoken：右键小球 → 设置 ngrok");
    ngrok = new Ngrok(path.join(dataDir, "ngrok"), log);
    send({ t: "status", s: "starting", detail: "准备 ngrok（首次需下载）" });
    const bin = await ngrok.ensureBinary(c.ngrokPath || "", (p) => send({ t: "status", s: "starting", detail: `下载 ngrok ${p}%` }));
    send({ t: "status", s: "starting", detail: "正在建立 ngrok 隧道" });
    base = await ngrok.start(bin, port, c.ngrokAuthtoken, c.ngrokDomain || "", "");
  } else {
    base = `http://127.0.0.1:${port}`;
  }
  bridge.publicBase = base.replace(/\/+$/, "");
  const url = `${base.replace(/\/+$/, "")}${bridge.mcpPath}`;
  log(`MCP 地址: ${url}`);
  send({ t: "url", url });
  send({ t: "status", s: "on", detail: c.root });
}

main().catch((e) => { send({ t: "error", m: String(e?.message ?? e) }); log(String(e?.stack ?? e)); setTimeout(() => process.exit(1), 300); });
