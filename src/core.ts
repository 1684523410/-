// 灵桥 Lingo Bridge core: an MCP server (Streamable HTTP) exposing a local workspace.
// No dependency on the vscode module, so it can be tested with plain Node.
import * as http from "node:http";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import fg from "fast-glob";
import { shortInstructions, fullGuide, readProjectRules } from "./guide";
import type { Desktop } from "./desktop";

export interface Host {
  /** Ask the user to approve a risky action. Resolve true to allow. */
  approve(kind: "write" | "command" | "grant", summary: string): Promise<boolean>;
  /**
   * Optional: grant dialog where the user can change the duration and the write permission.
   * minutes = 0 means "until the bridge stops". Without it, approve("grant") is used as-is.
   */
  approveGrant?(req: { path: string; minutes: number; write: boolean; reason: string; summary: string }): Promise<{ ok: boolean; minutes: number; write: boolean }>;
  log(line: string): void;
  /** Optional editor diagnostics (errors/warnings). */
  diagnostics?(relPath?: string): Promise<string>;
  /** Optional: open a file in the editor. */
  openFile?(absPath: string, line?: number): Promise<void>;
  /** Optional: progress note from the AI, shown to the user. */
  progress?(text: string): void;
}

export interface BridgeOptions {
  root: string;
  port: number;
  token: string;
  allowWrite: boolean;
  allowCommand: boolean;
  approveWrite: boolean;
  approveCommand: boolean;
  commandTimeoutSec: number;
  host: Host;
  /** Optional file to keep timed folder grants across restarts (updates, reconnects). */
  grantsFile?: string;
  /** Optional (灵桥小球 only): see and operate windows of programs the user approved. */
  desktop?: Desktop;
}

export const VERSION = "0.4.6";
const GRANT_DEFAULT_MIN = 60;
const GRANT_MAX_MIN = 1440;

/** expires = Infinity means until the bridge stops. */
export interface Grant { path: string; expires: number; reason: string; write: boolean }
const fmtLeft = (g: Grant) => g.expires === Infinity ? "直到小球/灵桥停止" : `剩余 ${Math.ceil((g.expires - Date.now()) / 60_000)} 分钟`;
const DEFAULT_IGNORE = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/out/**", "**/build/**", "**/.venv/**", "**/__pycache__/**"];
const MAX_READ = 200_000; // chars per file read
const MAX_OUT = 60_000; // chars of command output
const MAX_B64 = 4_000_000; // bytes per read_binary call
const MAX_UPLOAD = 2_000_000_000; // bytes per HTTP upload

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}
function fail(s: string) {
  return { content: [{ type: "text" as const, text: "错误: " + s }], isError: true };
}
function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + `\n…[已截断，共 ${s.length} 字符]` : s;
}

export class Bridge {
  private server?: http.Server;
  /** Public base URL (tunnel), set by the host after the tunnel is up. */
  publicBase = "";
  constructor(private o: BridgeOptions) {
    if (o.grantsFile) {
      try {
        const saved = JSON.parse(fs.readFileSync(o.grantsFile, "utf8")) as Grant[];
        this.grants = saved.filter((g) => g && typeof g.path === "string" && typeof g.expires === "number" && g.expires > Date.now() && fs.existsSync(g.path))
          .map((g) => ({ path: g.path, expires: g.expires, reason: g.reason || "", write: !!g.write && o.allowWrite }));
      } catch { /* none saved */ }
    }
  }

  /** Temporary folders the user approved. Timed ones survive restarts when grantsFile is set. */
  grants: Grant[] = [];

  private saveGrants() {
    if (!this.o.grantsFile) return;
    try { fs.writeFileSync(this.o.grantsFile, JSON.stringify(this.grants.filter((g) => g.expires !== Infinity))); } catch { /* ignore */ }
  }
  activeGrants(): Grant[] {
    const now = Date.now();
    const gone = this.grants.filter((g) => g.expires <= now);
    for (const g of gone) this.o.host.log(`⌛ 临时授权已到期收回: ${g.path}`);
    if (gone.length) { this.grants = this.grants.filter((g) => g.expires > now); this.saveGrants(); }
    return this.grants;
  }
  /** One line per active grant, for instructions and error messages. */
  grantsText(): string {
    return this.activeGrants().map((g) => `${g.path}（${g.write ? "读写" : "只读"}，${fmtLeft(g)}）`).join("；");
  }
  private grantFor(abs: string): Grant | undefined {
    const norm = (x: string) => (process.platform === "win32" ? x.toLowerCase() : x);
    return this.activeGrants().find((g) => {
      const rel = path.relative(norm(g.path), norm(abs));
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  }

  /**
   * Resolve a path. Relative paths live in the workspace root. An absolute path is
   * accepted only inside the root, or inside a temporary folder the user approved
   * (read-only: write=true is refused there).
   */
  resolve(p: string, write = false): string {
    const root = path.resolve(this.o.root);
    const abs = path.resolve(root, p || ".");
    const rel = path.relative(root, abs);
    if (!(rel.startsWith("..") || path.isAbsolute(rel))) return abs;
    const g = this.grantFor(abs);
    if (g) {
      if (write && !g.write) throw new Error(`${g.path} 目前是只读授权，不能修改: ${p}。需要修改请用 request_folder_access 申请 write:true（用户批准后升级为读写）`);
      return abs;
    }
    const gt = this.grantsText();
    throw new Error(`路径超出工作区: ${p}。${gt ? `当前已授权的文件夹：${gt}，这些文件夹及其子文件夹可直接用绝对路径访问。` : ""}如需访问其他文件夹，请用 request_folder_access 申请（用户批准后可用绝对路径访问）`);
  }
  rel(abs: string) {
    const r = path.relative(this.o.root, abs);
    if (r.startsWith("..") || path.isAbsolute(r)) return abs; // inside a temporary grant: show absolute path
    return r.split(path.sep).join("/") || ".";
  }

  buildMcp(): McpServer {
    const o = this.o;
    const mcp = new McpServer({ name: "lingo-bridge", version: VERSION }, {
      instructions: shortInstructions(o.root, { allowWrite: o.allowWrite, allowCommand: o.allowCommand, grants: this.grantsText(), windows: o.desktop ? o.desktop.text() || "无" : undefined }),
    });

    const guard = async <T>(name: string, args: unknown, fn: () => Promise<T>) => {
      o.host.log(`→ ${name} ${JSON.stringify(args).slice(0, 300)}`);
      try {
        const r = await fn();
        return r;
      } catch (e: any) {
        o.host.log(`✗ ${name}: ${e?.message ?? e}`);
        return fail(e?.message ?? String(e)) as any;
      }
    };

    mcp.registerTool("get_usage_guide", {
      description: "【第一次使用必读】获取灵桥的完整使用说明：环境、推荐工作流程、规则、工具一览和本项目的规则文件。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => guard("get_usage_guide", {}, async () => text(fullGuide(o.root, { allowWrite: o.allowWrite, allowCommand: o.allowCommand, grants: this.grantsText(), windows: o.desktop ? o.desktop.text() || "无" : undefined }))));

    mcp.registerTool("get_workspace_info", {
      description: "获取工作区概况：系统、命令行、根目录文件、识别出的项目类型、git 分支、规则文件。了解新项目时先调用。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => guard("get_workspace_info", {}, async () => {
      const root = o.root;
      const top = (await fsp.readdir(root, { withFileTypes: true }).catch(() => []))
        .map((d) => (d.isDirectory() ? d.name + "/" : d.name)).sort().slice(0, 200);
      const has = (f: string) => fs.existsSync(path.join(root, f));
      const kinds: string[] = [];
      if (has("package.json")) {
        try {
          const pj = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
          kinds.push(`Node.js（${pj.name ?? ""}；scripts: ${Object.keys(pj.scripts ?? {}).join(", ") || "无"}）`);
        } catch { kinds.push("Node.js"); }
      }
      if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) kinds.push("Python");
      if (has("Cargo.toml")) kinds.push("Rust");
      if (has("go.mod")) kinds.push("Go");
      if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts")) kinds.push("Java/Kotlin");
      if (fg.sync("*.sln", { cwd: root }).length || fg.sync("*.csproj", { cwd: root }).length) kinds.push(".NET");
      if (has("index.html")) kinds.push("静态网页");
      let branch = "不是 git 仓库";
      try { const h = fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8").trim(); branch = h.startsWith("ref:") ? h.replace(/^ref: refs\/heads\//, "") : h.slice(0, 12); } catch {}
      const rules = readProjectRules(root);
      return text([
        `根目录: ${root}`,
        `系统: ${process.platform === "win32" ? "Windows（命令行 PowerShell）" : process.platform + "（bash）"}`,
        `项目类型: ${kinds.join("；") || "未识别（可能是空项目）"}`,
        `git 分支: ${branch}`,
        `规则文件: ${rules ? rules.file : "无"}`,
        `临时授权的外部文件夹: ${this.grantsText() || "无"}`,
        `权限: 写入${o.allowWrite ? "开" : "关"}，命令${o.allowCommand ? "开" : "关"}，写入需审批${o.approveWrite ? "是" : "否"}，命令需审批${o.approveCommand ? "是" : "否"}`,
        `根目录内容:`,
        top.join("\n") || "(空)",
      ].join("\n"));
    }));

    mcp.registerTool("read_files", {
      description: "一次读取多个文件（最多 20 个），带行号。适合同时查看几个相关文件。",
      inputSchema: { paths: z.array(z.string()).min(1).max(20) },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("read_files", a, async () => {
      const parts: string[] = [];
      let budget = MAX_READ;
      for (const p of a.paths) {
        try {
          const abs = this.resolve(p);
          const raw = await fsp.readFile(abs, "utf8");
          const lines = raw.split(/\r?\n/);
          let body = lines.map((l, i) => `${String(i + 1).padStart(5)}│${l}`).join("\n");
          if (body.length > budget) body = body.slice(0, Math.max(0, budget)) + "\n…[已截断，请用 read_file 分段读取]";
          budget -= body.length;
          parts.push(`===== ${this.rel(abs)} (共 ${lines.length} 行) =====\n${body}`);
        } catch (e: any) { parts.push(`===== ${p} =====\n错误: ${e?.message ?? e}`); }
        if (budget <= 0) { parts.push("…[总长度达到上限，剩余文件未读取]"); break; }
      }
      return text(parts.join("\n\n"));
    }));

    mcp.registerTool("list_directory", {
      description: "列出工作区内某个目录的内容（文件夹以 / 结尾）。path 默认为根目录。",
      inputSchema: { path: z.string().optional().describe("相对路径，默认 .") },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("list_directory", a, async () => {
      const abs = this.resolve(a.path ?? ".");
      const items = await fsp.readdir(abs, { withFileTypes: true });
      const lines = items
        .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name))
        .slice(0, 1000)
        .map((d) => (d.isDirectory() ? d.name + "/" : d.name));
      return text(`${this.rel(abs)}:\n` + (lines.join("\n") || "(空)"));
    }));

    mcp.registerTool("find_files", {
      description: "按 glob 模式查找文件，例如 **/*.ts 或 src/**/index.*。默认忽略 node_modules、.git 等。",
      inputSchema: {
        pattern: z.string(),
        dir: z.string().optional().describe("在哪个目录下找，默认工作区根目录；可填临时授权文件夹的绝对路径"),
        limit: z.number().int().min(1).max(2000).optional(),
      },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("find_files", a, async () => {
      const files = await fg(a.pattern, { cwd: this.resolve(a.dir ?? "."), ignore: DEFAULT_IGNORE, dot: true, onlyFiles: true, suppressErrors: true });
      const lim = a.limit ?? 300;
      return text(files.slice(0, lim).join("\n") + (files.length > lim ? `\n…共 ${files.length} 个，仅显示 ${lim} 个` : "") || "没有匹配的文件");
    }));

    mcp.registerTool("search_text", {
      description: "在工作区文件中搜索文本或正则，返回 文件:行号: 内容。",
      inputSchema: {
        query: z.string(),
        regex: z.boolean().optional().describe("按正则搜索，默认 false"),
        case_sensitive: z.boolean().optional(),
        include: z.string().optional().describe("限定文件的 glob，默认 **/*"),
        dir: z.string().optional().describe("在哪个目录下搜，默认工作区根目录；可填临时授权文件夹的绝对路径"),
        max_results: z.number().int().min(1).max(1000).optional(),
      },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("search_text", a, async () => {
      const flags = a.case_sensitive ? "" : "i";
      const re = a.regex ? new RegExp(a.query, flags) : new RegExp(a.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      const base = this.resolve(a.dir ?? ".");
      const files = await fg(a.include ?? "**/*", { cwd: base, ignore: DEFAULT_IGNORE, dot: false, onlyFiles: true, suppressErrors: true });
      const max = a.max_results ?? 200;
      const out: string[] = [];
      for (const f of files) {
        if (out.length >= max) break;
        const abs = path.join(base, f);
        let st: fs.Stats;
        try { st = await fsp.stat(abs); } catch { continue; }
        if (st.size > 2_000_000) continue;
        let buf: Buffer;
        try { buf = await fsp.readFile(abs); } catch { continue; }
        if (buf.subarray(0, 8000).includes(0)) continue; // binary
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < max; i++) {
          if (re.test(lines[i])) out.push(`${this.rel(abs)}:${i + 1}: ${lines[i].slice(0, 300)}`);
        }
      }
      return text(out.join("\n") || "没有找到匹配");
    }));

    mcp.registerTool("file_info", {
      description: "查看文件大小、修改时间和 SHA-256（可选）。下载大文件前先用它确认大小，下载后比对哈希。",
      inputSchema: { path: z.string(), hash: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("file_info", a, async () => {
      const abs = this.resolve(a.path);
      const st = await fsp.stat(abs);
      if (!st.isFile()) throw new Error("不是文件: " + a.path);
      let h = "";
      if (a.hash) h = await sha256(abs);
      return text(JSON.stringify({ path: this.rel(abs), size: st.size, mtime: st.mtime.toISOString(), sha256: h || undefined }));
    }));

    mcp.registerTool("get_download_link", {
      description: "【整文件下载】返回一个 HTTP 直链，用 curl/wget 一次下完整个文件（任意二进制：dwg、docx、pdf、zip…），支持断点续传（Range）。比 read_file/read_binary 快得多。链接含令牌，只给自己用。上传同理：对 upload 链接 PUT 文件内容即可（需写入权限）。",
      inputSchema: { path: z.string() },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("get_download_link", a, async () => {
      const abs = this.resolve(a.path);
      const st = await fsp.stat(abs);
      const base = (this.publicBase || `http://127.0.0.1:${o.port}`).replace(/\/+$/, "");
      const q = "?path=" + encodeURIComponent(this.rel(abs));
      return text(JSON.stringify({
        size: st.size,
        download: `${base}${this.dlPath}${q}`,
        upload: `${base}${this.upPath}${q}`,
        curl: `curl -fL -H "ngrok-skip-browser-warning: 1" -C - -o "${path.basename(abs)}" "${base}${this.dlPath}${q}"`,
        note: "下载后可用 file_info(hash:true) 校验 SHA-256；响应头 X-File-Size 为文件大小。",
      }, null, 1));
    }));

    mcp.registerTool("read_binary", {
      description: "按字节读取任意文件，返回 base64（每次最多 4MB）。用于无法直连下载链接时；能用 get_download_link 时优先用直链。",
      inputSchema: { path: z.string(), offset: z.number().int().min(0).optional(), length: z.number().int().min(1).optional() },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("read_binary", a, async () => {
      const abs = this.resolve(a.path);
      const st = await fsp.stat(abs);
      const off = a.offset ?? 0;
      const len = Math.min(a.length ?? MAX_B64, MAX_B64, Math.max(0, st.size - off));
      const fh = await fsp.open(abs, "r");
      try {
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, off);
        const end = off + bytesRead;
        return text(`size=${st.size} offset=${off} bytes=${bytesRead} next=${end < st.size ? end : "EOF"}\n` + buf.subarray(0, bytesRead).toString("base64"));
      } finally { await fh.close(); }
    }));

    mcp.registerTool("read_file", {
      description: "读取文件内容，带行号。可用 start_line / end_line 只读一段（从 1 开始）。",
      inputSchema: { path: z.string(), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional() },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("read_file", a, async () => {
      const abs = this.resolve(a.path);
      const raw = await fsp.readFile(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const s = (a.start_line ?? 1) - 1;
      const e = Math.min(a.end_line ?? lines.length, lines.length);
      const body = lines.slice(s, e).map((l, i) => `${String(s + i + 1).padStart(5)}│${l}`).join("\n");
      return text(`${this.rel(abs)} (共 ${lines.length} 行，显示 ${s + 1}-${e})\n` + clip(body, MAX_READ));
    }));

    mcp.registerTool("request_folder_access", {
      description: "申请访问工作区以外的某个文件夹（例如另一个项目）。会在用户电脑上弹窗，由用户决定时长和是否给写入。【重要】一个文件夹批准一次，在有效期内它和它所有子文件夹都能直接用绝对路径访问，不需要也不要为同一文件夹或其子文件夹再次申请；不确定时先看 list_folder_access。默认申请读写（推进项目通常需要修改文件）；只看不改时才传 write:false。批准后可用：list_directory / find_files(dir) / search_text(dir) / read_file / read_files / file_info / get_download_link / read_binary，读写授权还可用 write_file / edit_file / delete_path / move_path / 上传。不要主动收回授权，到期会自动失效。",
      inputSchema: {
        path: z.string().describe("要访问的文件夹绝对路径，例如 D:\\2024\\YJKS_9_0_0\\YJKAgent"),
        minutes: z.number().int().min(0).max(GRANT_MAX_MIN).optional().describe(`建议时长（分钟），默认 ${GRANT_DEFAULT_MIN}，最长 ${GRANT_MAX_MIN}；0 表示直到小球停止。用户可以在弹窗里改`),
        write: z.boolean().optional().describe("是否需要写入权限，默认 true（读写）。只看不改时才设 false"),
        reason: z.string().optional().describe("一句话说明为什么要看/改这个文件夹，会显示给用户"),
      },
    }, async (a) => guard("request_folder_access", a, async () => {
      if (!path.isAbsolute(a.path)) throw new Error("请填绝对路径，例如 D:\\项目\\某文件夹");
      const abs = path.resolve(a.path);
      let st: fs.Stats;
      try { st = await fsp.stat(abs); } catch { throw new Error("文件夹不存在: " + abs); }
      if (!st.isDirectory()) throw new Error("不是文件夹: " + abs);
      if (path.parse(abs).root === abs) throw new Error("不能授权整个磁盘根目录，请指定具体文件夹");
      const wantWrite = a.write !== false && o.allowWrite;
      const minutes = a.minutes ?? GRANT_DEFAULT_MIN;
      const existing = this.grantFor(abs);
      // Already covered: never prompt again for the same folder or a subfolder, whatever duration or reason is asked.
      // Only a read-only grant asked to become writable goes back to the user.
      if (existing && (existing.write || !wantWrite)) {
        return text(`无需再次申请：${abs} 已在授权范围内（${existing.path}，${existing.write ? "读写" : "只读"}，${fmtLeft(existing)}），直接用绝对路径访问即可。不要为它或它的子文件夹重复申请。`);
      }
      const durText = (m: number) => m === 0 ? "直到小球停止" : `${m} 分钟`;
      const reason = a.reason || "（未说明）";
      const summary = `文件夹: ${abs}\n权限: ${wantWrite ? "读写（可修改、删除、移动其中文件）" : "只读（可浏览、搜索、读取、下载；不能修改）"}\n时长: ${durText(minutes)}，到期自动收回\n原因: ${reason}`;
      let res: { ok: boolean; minutes: number; write: boolean };
      if (o.host.approveGrant) res = await o.host.approveGrant({ path: abs, minutes, write: wantWrite, reason, summary });
      else res = { ok: await o.host.approve("grant", summary), minutes, write: wantWrite };
      if (!res.ok) throw new Error("用户拒绝了这次临时授权，不要重复申请，请询问用户");
      const m = Math.max(0, Math.min(GRANT_MAX_MIN, Math.floor(res.minutes)));
      const w = !!res.write && o.allowWrite;
      // A new grant replaces any grant for the same folder or a subfolder of it.
      this.grants = this.activeGrants().filter((x) => { const r = path.relative(abs.toLowerCase(), x.path.toLowerCase()); return !(r === "" || (!r.startsWith("..") && !path.isAbsolute(r))); });
      const g: Grant = { path: abs, expires: m === 0 ? Infinity : Date.now() + m * 60_000, reason: a.reason || "", write: w };
      this.grants.push(g);
      this.saveGrants();
      o.host.log(`🔓 临时${w ? "读写" : "只读"}授权: ${abs}（${durText(m)}）`);
      const until = g.expires === Infinity ? "直到小球停止" : `有效至 ${new Date(g.expires).toLocaleString("zh-CN", { hour12: false })}（${m} 分钟）`;
      const changed = (m !== minutes || w !== wantWrite) ? `\n注意：用户调整了授权（申请 ${durText(minutes)}${wantWrite ? "读写" : "只读"}，批准 ${durText(m)}${w ? "读写" : "只读"}）。` : "";
      return text(`已获得临时${w ? "读写" : "只读"}授权：${abs}\n${until}。${changed}\n用法：路径填绝对路径，例如 list_directory {"path":"${abs.replace(/\\/g, "\\\\")}"}；find_files / search_text 用 dir 参数。${w ? "写入操作仍可能按用户设置弹窗审批。" : ""}有效期内这个文件夹及其子文件夹都不需要再申请。`);
    }));

    mcp.registerTool("list_folder_access", {
      description: "查看当前有效的临时授权文件夹、权限（只读/读写）及剩余时间。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => guard("list_folder_access", {}, async () => {
      const gs = this.activeGrants();
      if (!gs.length) return text("当前没有临时授权的文件夹。");
      return text(gs.map((g) => `${g.path}  ${g.write ? "读写" : "只读"}  ${fmtLeft(g)}${g.reason ? "  原因: " + g.reason : ""}`).join("\n"));
    }));

    if (o.desktop) o.desktop.register(mcp, guard);

    mcp.registerTool("revoke_folder_access", {
      description: "收回临时授权。只在用户明确要求收回时调用，平时不要调用（到期会自动失效）。path 不填则收回全部。",
      inputSchema: { path: z.string().optional() },
    }, async (a) => guard("revoke_folder_access", a, async () => {
      const before = this.activeGrants().length;
      if (a.path) { const abs = path.resolve(a.path); this.grants = this.grants.filter((g) => g.path !== abs); }
      else this.grants = [];
      this.saveGrants();
      const n = before - this.grants.length;
      if (n) o.host.log(`🔒 已收回 ${n} 个临时授权`);
      return text(n ? `已收回 ${n} 个临时授权。` : "没有匹配的临时授权。");
    }));

    const checkWrite = async (summary: string) => {
      if (!o.allowWrite) throw new Error("用户在设置里关闭了写入权限");
      if (o.approveWrite && !(await o.host.approve("write", summary))) throw new Error("用户拒绝了这次修改");
    };

    mcp.registerTool("write_file", {
      description: "创建或整体覆盖一个文件（会自动创建上级目录）。小改动请用 edit_file。",
      inputSchema: { path: z.string(), content: z.string() },
      annotations: { destructiveHint: true },
    }, async (a) => guard("write_file", { path: a.path, bytes: a.content.length }, async () => {
      const abs = this.resolve(a.path, true);
      const existed = fs.existsSync(abs);
      await checkWrite(`${existed ? "覆盖" : "新建"} ${this.rel(abs)}（${a.content.length} 字符）`);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, a.content, "utf8");
      return text(`${existed ? "已覆盖" : "已新建"} ${this.rel(abs)}`);
    }));

    mcp.registerTool("edit_file", {
      description: "精确替换文件中的一段文本。old_text 必须与文件内容完全一致且唯一（除非 replace_all）。",
      inputSchema: { path: z.string(), old_text: z.string(), new_text: z.string(), replace_all: z.boolean().optional() },
      annotations: { destructiveHint: true },
    }, async (a) => guard("edit_file", { path: a.path }, async () => {
      const abs = this.resolve(a.path, true);
      let raw = await fsp.readFile(abs, "utf8");
      const crlf = raw.includes("\r\n");
      let oldT = a.old_text, newT = a.new_text;
      if (crlf && !oldT.includes("\r\n")) { oldT = oldT.replace(/\n/g, "\r\n"); newT = newT.replace(/\n/g, "\r\n"); }
      const count = raw.split(oldT).length - 1;
      if (count === 0) throw new Error("没找到 old_text，请先 read_file 确认原文");
      if (count > 1 && !a.replace_all) throw new Error(`old_text 出现了 ${count} 次，请加上下文让它唯一，或设 replace_all`);
      await checkWrite(`修改 ${this.rel(abs)}（替换 ${a.replace_all ? count : 1} 处）`);
      raw = a.replace_all ? raw.split(oldT).join(newT) : raw.replace(oldT, () => newT);
      await fsp.writeFile(abs, raw, "utf8");
      return text(`已修改 ${this.rel(abs)}，替换 ${a.replace_all ? count : 1} 处`);
    }));

    mcp.registerTool("delete_path", {
      description: "删除文件或文件夹（文件夹会递归删除）。",
      inputSchema: { path: z.string() },
      annotations: { destructiveHint: true },
    }, async (a) => guard("delete_path", a, async () => {
      const abs = this.resolve(a.path, true);
      if (abs === path.resolve(o.root)) throw new Error("不能删除工作区根目录");
      if (this.grants.some((g) => g.path === abs)) throw new Error("不能删除临时授权的文件夹本身");
      await checkWrite(`删除 ${this.rel(abs)}`);
      await fsp.rm(abs, { recursive: true, force: false });
      return text(`已删除 ${this.rel(abs)}`);
    }));

    mcp.registerTool("move_path", {
      description: "移动或重命名文件/文件夹。",
      inputSchema: { from: z.string(), to: z.string() },
      annotations: { destructiveHint: true },
    }, async (a) => guard("move_path", a, async () => {
      const from = this.resolve(a.from, true), to = this.resolve(a.to, true);
      await checkWrite(`移动 ${this.rel(from)} → ${this.rel(to)}`);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(from, to);
      return text(`已移动 ${this.rel(from)} → ${this.rel(to)}`);
    }));

    mcp.registerTool("run_command", {
      description: `在工作区里运行一条命令并返回输出。Windows 下用 PowerShell，其他系统用 bash/sh。超时默认 ${o.commandTimeoutSec} 秒。不要运行需要交互输入的命令；长期运行的服务请加 background:true。`,
      inputSchema: {
        command: z.string(),
        cwd: z.string().optional().describe("相对工作区的目录，默认根目录"),
        timeout_sec: z.number().int().min(1).max(3600).optional(),
        background: z.boolean().optional().describe("后台启动，不等待结束（用于开发服务器等）"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    }, async (a) => guard("run_command", a, async () => {
      if (!o.allowCommand) throw new Error("用户在设置里关闭了运行命令权限");
      const cwd = this.resolve(a.cwd ?? ".");
      if (o.approveCommand && !(await o.host.approve("command", `${a.command}\n（目录: ${this.rel(cwd)}）`))) throw new Error("用户拒绝运行这条命令");
      return text(await runShell(a.command, cwd, (a.timeout_sec ?? o.commandTimeoutSec) * 1000, !!a.background));
    }));

    if (o.host.diagnostics) {
      mcp.registerTool("get_diagnostics", {
        description: "获取编辑器里的错误和警告（来自 VS Code 语言服务）。可指定文件，默认整个工作区。",
        inputSchema: { path: z.string().optional() },
        annotations: { readOnlyHint: true },
      }, async (a) => guard("get_diagnostics", a, async () => text(await o.host.diagnostics!(a.path))));
    }
    if (o.host.openFile) {
      mcp.registerTool("open_in_editor", {
        description: "在用户的 VS Code 里打开文件，方便用户查看。",
        inputSchema: { path: z.string(), line: z.number().int().min(1).optional() },
      }, async (a) => guard("open_in_editor", a, async () => {
        await o.host.openFile!(this.resolve(a.path), a.line);
        return text("已在编辑器中打开");
      }));
    }
    if (o.host.progress) {
      mcp.registerTool("report_progress", {
        description: "把当前进度告诉用户（会显示在 VS Code 里）。长任务每完成一个阶段调用一次。",
        inputSchema: { message: z.string() },
      }, async (a) => { o.host.progress!(a.message); return text("ok"); });
    }
    return mcp;
  }

  get mcpPath() { return `/mcp/${this.o.token}`; }
  get dlPath() { return `/dl/${this.o.token}`; }
  get upPath() { return `/up/${this.o.token}`; }

  /** Whole-file download (GET/HEAD, Range) and upload (PUT) over plain HTTP. */
  private async fileHttp(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const o = this.o;
    const p = url.searchParams.get("path") ?? "";
    let abs: string;
    try { abs = this.resolve(p, url.pathname === this.upPath); } catch (e: any) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end(String(e.message)); return; }
    if (url.pathname === this.upPath) {
      if (req.method !== "PUT" && req.method !== "POST") { res.writeHead(405, { Allow: "PUT" }).end(); return; }
      if (!o.allowWrite) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("用户关闭了写入权限"); return; }
      const exists = fs.existsSync(abs);
      if (o.approveWrite && !(await o.host.approve("write", `上传${exists ? "覆盖" : "新建"}文件 ${this.rel(abs)}`))) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("用户拒绝了这次写入"); return;
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const tmp = abs + ".lingo-upload";
      let size = 0;
      const hash = crypto.createHash("sha256");
      await new Promise<void>((ok, bad) => {
        const ws = fs.createWriteStream(tmp);
        req.on("data", (c: Buffer) => { size += c.length; hash.update(c); if (size > MAX_UPLOAD) { req.destroy(); ws.destroy(); bad(new Error("文件过大")); } });
        req.pipe(ws);
        ws.on("finish", () => ok());
        ws.on("error", bad); req.on("error", bad);
      }).catch(async (e) => { await fsp.rm(tmp, { force: true }); throw e; });
      await fsp.rename(tmp, abs);
      o.host.log(`↑ 上传 ${this.rel(abs)} (${size} 字节)`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, path: this.rel(abs), size, sha256: hash.digest("hex") }));
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
    let st: fs.Stats;
    try { st = await fsp.stat(abs); } catch { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("文件不存在: " + p); return; }
    if (!st.isFile()) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("不是文件（文件夹请先压缩成 zip）"); return; }
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (m && st.size > 0) {
      if (m[1] === "") { start = Math.max(0, st.size - Number(m[2])); }
      else { start = Number(m[1]); if (m[2] !== "") end = Math.min(end, Number(m[2])); }
      if (start > end || start >= st.size) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }).end(); return; }
      status = 206;
    }
    const headers: Record<string, string | number> = {
      "content-type": "application/octet-stream",
      "content-length": st.size === 0 ? 0 : end - start + 1,
      "accept-ranges": "bytes",
      "x-file-size": st.size,
      "last-modified": st.mtime.toUTCString(),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`,
    };
    if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(status, headers);
    if (req.method === "HEAD" || st.size === 0) { res.end(); return; }
    o.host.log(`↓ 下载 ${this.rel(abs)} ${status === 206 ? `[${start}-${end}]` : ""}(${st.size} 字节)`);
    await new Promise<void>((ok) => {
      const rs = fs.createReadStream(abs, { start, end });
      rs.on("error", () => { res.destroy(); ok(); });
      res.on("close", () => { rs.destroy(); ok(); });
      rs.pipe(res);
    });
  }

  async start(): Promise<void> {
    if (this.server) return;
    const srv = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://x");
        // CORS for browser-based clients
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,POST,DELETE,OPTIONS");
        res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, X-File-Size, Content-Range, Content-Length");
        if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
        if (url.pathname === "/health") { res.writeHead(200, { "content-type": "text/plain" }).end("ok"); return; }
        if (url.pathname === this.dlPath || url.pathname === this.upPath) { await this.fileHttp(req, res, url); return; }

        const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const okPath = url.pathname === this.mcpPath || url.pathname === this.mcpPath + "/";
        const okHeader = (url.pathname === "/mcp" || url.pathname === "/mcp/") && bearer === this.o.token;
        if (!okPath && !okHeader) { res.writeHead(401, { "content-type": "text/plain" }).end("unauthorized"); return; }

        if (req.method !== "POST") {
          res.writeHead(405, { "content-type": "application/json", Allow: "POST" })
            .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null }));
          return;
        }
        const body = await readBody(req);
        // Stateless: a fresh server+transport per request.
        const mcp = this.buildMcp();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e: any) {
        this.o.host.log("HTTP 错误: " + (e?.stack ?? e));
        if (!res.headersSent) res.writeHead(500).end("internal error");
      }
    });
    await new Promise<void>((ok, bad) => {
      srv.once("error", bad);
      srv.listen(this.o.port, "127.0.0.1", () => ok());
    });
    this.server = srv;
    this.o.host.log(`本地 MCP 服务已启动: http://127.0.0.1:${this.o.port}${this.mcpPath}`);
  }

  async stop() {
    const s = this.server; this.server = undefined;
    if (s) await new Promise<void>((ok) => s.close(() => ok()));
  }
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((ok, bad) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => { size += c.length; if (size > 20_000_000) { bad(new Error("请求体过大")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      const s = Buffer.concat(chunks).toString("utf8");
      try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); }
    });
    req.on("error", bad);
  });
}

export function runShell(command: string, cwd: string, timeoutMs: number, background: boolean): Promise<string> {
  const win = process.platform === "win32";
  const file = win ? "powershell.exe" : (fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
  const args = win
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
       "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; " + command]
    : ["-lc", command];
  return new Promise((ok) => {
    const child = spawn(file, args, { cwd, env: process.env, windowsHide: true, detached: background && !win });
    if (background) {
      let early = "";
      child.stdout?.on("data", (d) => { early += d; });
      child.stderr?.on("data", (d) => { early += d; });
      child.unref();
      setTimeout(() => ok(`已在后台启动 (pid ${child.pid})。前 3 秒输出:\n${clip(early, 8000) || "(无)"}`), 3000);
      return;
    }
    let out = "";
    const add = (d: Buffer) => { out += d.toString("utf8"); if (out.length > MAX_OUT * 2) out = out.slice(-MAX_OUT * 2); };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(t); ok(`启动失败: ${e.message}`); });
    child.on("close", (code) => {
      clearTimeout(t);
      const head = timedOut ? `超时（${timeoutMs / 1000}s）已终止` : `退出码 ${code}`;
      ok(`${head}\n${clip(out.length > MAX_OUT ? "…" + out.slice(-MAX_OUT) : out, MAX_OUT + 100) || "(无输出)"}`);
    });
  });
}

function killTree(pid?: number) {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else process.kill(pid, "SIGKILL");
  } catch { /* ignore */ }
}

function sha256(abs: string): Promise<string> {
  return new Promise((ok, bad) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(abs).on("data", (c) => h.update(c)).on("end", () => ok(h.digest("hex"))).on("error", bad);
  });
}
