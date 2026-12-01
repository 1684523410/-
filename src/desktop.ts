// 灵桥小球: let the AI see and operate windows of programs the user approved (per program, timed).
// The Windows work (listing, capturing, input) is done by LingoBall.exe; this file holds the grants and the MCP tools.
import * as fs from "node:fs";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export interface WinInfo { hwnd: number; title: string; proc: string; w: number; h: number; minimized: boolean }
export interface WinGrant { proc: string; title: string; expires: number; control: boolean; reason: string }

export interface DesktopHost {
  /** Run a Windows operation in LingoBall.exe. Throws with a readable message on failure. */
  desktop(op: string, args: Record<string, unknown>): Promise<any>;
  approveWindow(req: { hwnd: number; proc: string; title: string; minutes: number; control: boolean; reason: string }): Promise<{ ok: boolean; minutes: number; control: boolean }>;
  log(line: string): void;
  progress?(text: string): void;
}

const DEFAULT_MIN = 60, MAX_MIN = 1440;
const left = (g: WinGrant) => g.expires === Infinity ? "直到小球停止" : `剩余 ${Math.ceil((g.expires - Date.now()) / 60_000)} 分钟`;

export class Desktop {
  grants: WinGrant[] = [];
  /** Scale of the last screenshot per window, so click coordinates match the picture the AI saw. */
  private shots = new Map<number, { scale: number }>();

  constructor(private h: DesktopHost, private file?: string) {
    if (file) {
      try {
        this.grants = (JSON.parse(fs.readFileSync(file, "utf8")) as WinGrant[])
          .filter((g) => g && typeof g.proc === "string" && typeof g.expires === "number" && g.expires > Date.now());
      } catch { /* none */ }
    }
  }
  private save() {
    if (!this.file) return;
    try { fs.writeFileSync(this.file, JSON.stringify(this.grants.filter((g) => g.expires !== Infinity))); } catch { /* ignore */ }
  }
  active(): WinGrant[] {
    const now = Date.now();
    const gone = this.grants.filter((g) => g.expires <= now);
    for (const g of gone) this.h.log(`⌛ 窗口授权已到期收回: ${g.proc}`);
    if (gone.length) { this.grants = this.grants.filter((g) => g.expires > now); this.save(); }
    return this.grants;
  }
  text(): string {
    return this.active().map((g) => `${g.proc}（${g.control ? "可查看+操作" : "仅查看"}，${left(g)}）`).join("；");
  }
  revokeAll() { const n = this.grants.length; this.grants = []; this.save(); if (n) this.h.log(`🔒 已收回全部窗口授权（${n} 个）`); return n; }
  private grantFor(proc: string) { return this.active().find((g) => g.proc === proc.toLowerCase()); }

  /** Resolve a window by handle or program name ("YJKS.exe" / "YJKS"). */
  private async find(win: string | number | undefined): Promise<WinInfo> {
    const list: WinInfo[] = await this.h.desktop("list", {});
    let w: WinInfo | undefined;
    if (win === undefined || win === "") {
      const gs = this.active();
      if (gs.length !== 1) throw new Error("请用 window 参数指定窗口（list_windows 里的 hwnd 或程序名）");
      w = pick(list.filter((x) => x.proc === gs[0].proc));
    } else if (typeof win === "number" || /^\d+$/.test(String(win))) {
      w = list.find((x) => x.hwnd === Number(win));
    } else {
      let p = String(win).toLowerCase().trim();
      if (!p.endsWith(".exe")) p += ".exe";
      w = pick(list.filter((x) => x.proc === p)) ?? pick(list.filter((x) => x.title.toLowerCase().includes(String(win).toLowerCase())));
    }
    if (!w) throw new Error(`找不到窗口: ${win}。先用 list_windows 看看当前打开的窗口`);
    return w;
  }
  private async allowed(win: string | number | undefined, control: boolean): Promise<WinInfo> {
    const w = await this.find(win);
    const g = this.grantFor(w.proc);
    if (!g) throw new Error(`${w.proc} 还没有授权。请先用 request_window_access 申请（用户批准后可用）`);
    if (control && !g.control) throw new Error(`${w.proc} 目前只授权了查看，不能操作。需要操作请用 request_window_access 申请 control:true`);
    return w;
  }
  private pt(w: WinInfo, x: number, y: number) {
    const s = this.shots.get(w.hwnd)?.scale;
    if (!s) throw new Error("请先对这个窗口调用 screenshot_window，坐标以截图里的像素为准");
    return { x: Math.round(x / s), y: Math.round(y / s) };
  }

  register(mcp: McpServer, guard: <T>(name: string, args: unknown, fn: () => Promise<T>) => Promise<T>) {
    const txt = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
    const winArg = z.union([z.string(), z.number()]).optional().describe("窗口：list_windows 里的 hwnd，或程序名如 YJKS.exe。只有一个授权程序时可省略");

    mcp.registerTool("list_windows", {
      description: "列出用户电脑上当前打开的窗口（标题、程序名、hwnd、是否已授权）。要查看或操作某个软件前先用它找到窗口。",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => guard("list_windows", {}, async () => {
      const list: WinInfo[] = await this.h.desktop("list", {});
      if (!list.length) return txt("没有可见窗口。");
      return txt(list.map((w) => {
        const g = this.grantFor(w.proc);
        return `hwnd=${w.hwnd}  ${w.proc}  「${w.title}」 ${w.w}×${w.h}${w.minimized ? " 最小化" : ""}${g ? `  ✅已授权(${g.control ? "查看+操作" : "仅查看"}，${left(g)})` : ""}`;
      }).join("\n"));
    }));

    mcp.registerTool("request_window_access", {
      description: "申请查看/操作某个软件的窗口。小球会弹窗给用户看窗口预览，用户决定时长、是否允许操作（鼠标键盘）。授权按程序计：批准后这个程序的所有窗口在有效期内都可用，不要重复申请；先看 list_windows 里是否已授权。",
      inputSchema: {
        window: z.union([z.string(), z.number()]).describe("list_windows 里的 hwnd，或程序名如 YJKS.exe"),
        minutes: z.number().int().min(0).max(MAX_MIN).optional().describe(`建议时长（分钟），默认 ${DEFAULT_MIN}，0 表示直到小球停止`),
        control: z.boolean().optional().describe("是否需要操作（点击、输入、按键、滚动）。默认 true；只需要看时设 false"),
        reason: z.string().optional().describe("一句话说明要做什么，会显示给用户"),
      },
    }, async (a) => guard("request_window_access", a, async () => {
      const w = await this.find(a.window);
      const want = a.control !== false;
      const g = this.grantFor(w.proc);
      if (g && (g.control || !want)) return txt(`无需再次申请：${w.proc} 已授权（${g.control ? "查看+操作" : "仅查看"}，${left(g)}）。直接用 screenshot_window 等工具。`);
      const minutes = a.minutes ?? DEFAULT_MIN;
      const r = await this.h.approveWindow({ hwnd: w.hwnd, proc: w.proc, title: w.title, minutes, control: want, reason: a.reason || "" });
      if (!r.ok) throw new Error("用户拒绝了这次窗口授权，不要重复申请，请询问用户");
      const m = Math.max(0, Math.min(MAX_MIN, Math.floor(r.minutes)));
      this.grants = this.active().filter((x) => x.proc !== w.proc);
      const ng: WinGrant = { proc: w.proc, title: w.title, expires: m === 0 ? Infinity : Date.now() + m * 60_000, control: !!r.control, reason: a.reason || "" };
      this.grants.push(ng); this.save();
      this.h.log(`🪟 窗口授权: ${w.proc}（${ng.control ? "查看+操作" : "仅查看"}，${m === 0 ? "直到停止" : m + " 分钟"}）`);
      return txt(`已获得 ${w.proc} 的${ng.control ? "查看+操作" : "仅查看"}授权，${left(ng)}。先用 screenshot_window 看窗口，操作坐标以截图像素为准。有效期内不要重复申请。`);
    }));

    mcp.registerTool("screenshot_window", {
      description: "截取已授权软件的窗口画面（只截这个窗口，不截整个屏幕）。返回图片和尺寸；之后 window_click 等工具的 x、y 就用这张截图里的像素坐标。界面变化后要重新截图。",
      inputSchema: { window: winArg, max_width: z.number().int().min(400).max(2560).optional().describe("图片最大宽度，默认 1280") },
      annotations: { readOnlyHint: true },
    }, async (a) => guard("screenshot_window", a, async () => {
      const w = await this.allowed(a.window, false);
      const r = await this.h.desktop("shot", { hwnd: w.hwnd, maxWidth: a.max_width || 1280 });
      this.shots.set(w.hwnd, { scale: r.scale });
      return { content: [
        { type: "image" as const, data: r.data, mimeType: r.mime },
        { type: "text" as const, text: `${w.proc}「${r.title || w.title}」 hwnd=${w.hwnd}，截图 ${r.width}×${r.height} 像素${r.note ? "。" + r.note : ""}` },
      ] };
    }));

    mcp.registerTool("window_click", {
      description: "在已授权（可操作）的窗口里点击。x、y 是最近一次 screenshot_window 截图里的像素坐标。点完建议重新截图确认。",
      inputSchema: {
        window: winArg, x: z.number(), y: z.number(),
        button: z.enum(["left", "right", "middle"]).optional(), double: z.boolean().optional().describe("双击"),
      },
    }, async (a) => guard("window_click", a, async () => {
      const w = await this.allowed(a.window, true);
      const p = this.pt(w, a.x, a.y);
      await this.h.desktop("click", { hwnd: w.hwnd, ...p, button: a.button || "left", double: !!a.double });
      this.h.progress?.(`操作 ${w.proc}：点击`);
      return txt(`已${a.double ? "双击" : "点击"} (${a.x}, ${a.y})`);
    }));

    mcp.registerTool("window_drag", {
      description: "在已授权（可操作）的窗口里按住左键从一点拖到另一点（截图像素坐标）。",
      inputSchema: { window: winArg, x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() },
    }, async (a) => guard("window_drag", a, async () => {
      const w = await this.allowed(a.window, true);
      const p1 = this.pt(w, a.x1, a.y1), p2 = this.pt(w, a.x2, a.y2);
      await this.h.desktop("drag", { hwnd: w.hwnd, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
      this.h.progress?.(`操作 ${w.proc}：拖动`);
      return txt("已拖动");
    }));

    mcp.registerTool("window_scroll", {
      description: "在已授权（可操作）窗口的某个位置滚动鼠标滚轮。amount 正数向上、负数向下，1 = 一格。",
      inputSchema: { window: winArg, x: z.number(), y: z.number(), amount: z.number().int().min(-50).max(50) },
    }, async (a) => guard("window_scroll", a, async () => {
      const w = await this.allowed(a.window, true);
      const p = this.pt(w, a.x, a.y);
      await this.h.desktop("scroll", { hwnd: w.hwnd, ...p, amount: a.amount });
      return txt(`已滚动 ${a.amount} 格`);
    }));

    mcp.registerTool("window_type", {
      description: "向已授权（可操作）的窗口输入文字（先用 window_click 点中输入框）。\\n 会按回车。",
      inputSchema: { window: winArg, text: z.string().max(5000) },
    }, async (a) => guard("window_type", { window: a.window, len: a.text.length }, async () => {
      const w = await this.allowed(a.window, true);
      await this.h.desktop("type", { hwnd: w.hwnd, text: a.text });
      this.h.progress?.(`操作 ${w.proc}：输入文字`);
      return txt(`已输入 ${a.text.length} 个字符`);
    }));

    mcp.registerTool("window_key", {
      description: "向已授权（可操作）的窗口按键或组合键，例如 enter、esc、tab、ctrl+s、ctrl+shift+z、alt+f、f5、up、pagedown。",
      inputSchema: { window: winArg, keys: z.string(), times: z.number().int().min(1).max(50).optional() },
    }, async (a) => guard("window_key", a, async () => {
      const w = await this.allowed(a.window, true);
      if (/(^|\+)(win|lwin|rwin)(\+|$)/i.test(a.keys)) throw new Error("不允许使用 Win 键");
      if (/alt\+f4/i.test(a.keys) || /ctrl\+alt\+del/i.test(a.keys)) throw new Error("不允许关闭窗口或系统组合键，如需关闭请询问用户");
      await this.h.desktop("key", { hwnd: w.hwnd, keys: a.keys, times: a.times || 1 });
      return txt(`已按 ${a.keys}${(a.times || 1) > 1 ? " ×" + a.times : ""}`);
    }));
  }
}

/** Prefer the biggest visible window of a program. */
function pick(ws: WinInfo[]): WinInfo | undefined {
  return ws.slice().sort((a, b) => Number(a.minimized) - Number(b.minimized) || b.w * b.h - a.w * a.h)[0];
}
