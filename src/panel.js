'use strict';
// A side panel for an app: a small floating window at the right edge of the
// screen that shows one of the app's pages, plus an icon in the menu bar that
// opens and closes it. It never takes over: the app you were using stays the
// active one, and you can keep working with the panel open.
//
// On a Mac it's a little program in JavaScript for Automation (macOS's own
// scripting, nothing to install, no permissions, no administrator): a
// non-activating panel with Apple's frosted-glass background and a web view
// inside, kept running by a LaunchAgent. It also tries to claim a key combo
// for the whole Mac (Carbon hot keys need no permissions either).
//
// On Windows it's a little PowerShell program (Windows' own .NET, nothing to
// install, no administrator): an icon in the notification area, a key combo for
// the whole PC (RegisterHotKey), and the page in an Edge, Chrome or Brave app
// window kept at the right edge of the screen, shown and hidden in place. A small
// node helper started at login (the Run key) keeps it running.
//
// Elsewhere (or if that can't start) the page opens in a narrow app window
// on the right instead.
//
//   const P = require('./panel')({ app: 'magpie', home, title: 'magpie', width: 380, height: 600,
//                                  icon: { grid, ink }, hotkey: '^~v' })
//   P.setUp({ url })   P.show()   P.hide()   P.toggle()   P.status()   P.tearDown()
//   P.resize({ width, height, where: 'side' | 'corner' })   (kept for next time)
//   P.upgrade()        (after an update: swap in the newest panel program)

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const MAC = process.platform === 'darwin';
const WIN = process.platform === 'win32';

// ── a tiny PNG writer, for the menu bar icon ──
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A PNG of pixel art: rows of letters, a letter → colour map, `scale` pixels per letter, centred in a size×size square. */
function png(grid, ink, { scale = 2, size = 0 } = {}) {
  const gw = Math.max(...grid.map((r) => r.length)), gh = grid.length;
  const W = Math.max(size, gw * scale), H = Math.max(size, gh * scale);
  const ox = Math.floor((W - gw * scale) / 2), oy = Math.floor((H - gh * scale) / 2);
  const raw = Buffer.alloc((W * 4 + 1) * H);
  const hex = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); return m ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4), 16)] : null; };
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const c = hex(ink[grid[y][x]]);
    if (!c) continue;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const px = ox + x * scale + dx, py = oy + y * scale + dy;
      const i = py * (W * 4 + 1) + 1 + px * 4;
      raw[i] = c[0]; raw[i + 1] = c[1]; raw[i + 2] = c[2]; raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ── key combos: "^~v" (ctrl+option+v) → Carbon key code and modifiers ──
const KEYCODES = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46, space: 49 };
function carbonKey(equiv) {
  const m = /^([\^~$@]*)(.+)$/.exec(String(equiv || ''));
  if (!m || KEYCODES[m[2].toLowerCase()] == null) return null;
  let mods = 0;
  if (m[1].includes('@')) mods |= 256;  // cmdKey
  if (m[1].includes('$')) mods |= 512;  // shiftKey
  if (m[1].includes('~')) mods |= 2048; // optionKey
  if (m[1].includes('^')) mods |= 4096; // controlKey
  return { code: KEYCODES[m[2].toLowerCase()], mods };
}

// ── the same combo for Windows: RegisterHotKey's modifiers and virtual-key code ──
function winKey(equiv) {
  const m = /^([\^~$@]*)(.+)$/.exec(String(equiv || ''));
  if (!m) return null;
  const k = m[2].toLowerCase();
  const vk = /^[a-z]$/.test(k) ? k.toUpperCase().charCodeAt(0) : /^[0-9]$/.test(k) ? k.charCodeAt(0) : k === 'space' ? 0x20 : 0;
  if (!vk) return null;
  let mods = 0;
  if (m[1].includes('~')) mods |= 1; // MOD_ALT (the Mac's option)
  if (m[1].includes('^')) mods |= 2; // MOD_CONTROL
  if (m[1].includes('$')) mods |= 4; // MOD_SHIFT
  if (m[1].includes('@')) mods |= 8; // MOD_WIN (the Mac's cmd)
  return { vk, mods };
}

// ── the panel program on Windows (PowerShell, with a little C# for the window work) ──
const WIN_HOST = String.raw`
$ErrorActionPreference = 'Stop'
$cfg = [IO.File]::ReadAllText($env:PANEL_CONF) | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if (-not ('DPPanel' -as [type])) {
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public class DPPanel : ApplicationContext {
  [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

  class Keys : NativeWindow {
    DPPanel p;
    public Keys(DPPanel p) { this.p = p; CreateHandle(new CreateParams()); }
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x0312) { try { p.Toggle(); } catch (Exception e) { p.Err = e.Message; } }
      base.WndProc(ref m);
    }
  }

  public string App, Title, Tip, Browser, Url, UrlFile, CmdFile, StatusFile, IconFile, Where, Err = "";
  public int W, H;
  public string Hotkey = "none", HotkeyWhy = "";
  Keys keys;
  NotifyIcon tray;
  System.Windows.Forms.Timer timer;
  IntPtr win = IntPtr.Zero;
  string loaded = "", lastSeq = "";
  DateTime waitingSince = DateTime.MinValue;
  int beat = 0;
  bool quitting = false;

  public DPPanel(string app, string title, string tip, string browser, string url, string urlFile, string cmdFile, string statusFile,
                 string iconFile, int w, int h, string where, uint mods, uint vk) {
    App = app; Title = title; Tip = tip; Browser = browser; Url = url; UrlFile = urlFile; CmdFile = cmdFile; StatusFile = statusFile;
    IconFile = iconFile; W = w; H = h; Where = where;
    keys = new Keys(this);
    if (vk != 0) {
      if (RegisterHotKey(keys.Handle, 1, mods | 0x4000, vk)) Hotkey = "windows";
      else {
        int e = Marshal.GetLastWin32Error();
        HotkeyWhy = e == 1409 ? "another app already uses that key combo" : "Windows said " + e;
      }
    } else HotkeyWhy = "no key combo set";
    tray = new NotifyIcon();
    try { tray.Icon = Icon.FromHandle(new Bitmap(IconFile).GetHicon()); } catch { tray.Icon = SystemIcons.Application; }
    tray.Text = (Tip.Length > 63 ? Tip.Substring(0, 63) : Tip);
    tray.MouseClick += delegate (object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) { try { Toggle(); } catch (Exception x) { Err = x.Message; } } };
    var menu = new ContextMenuStrip();
    menu.Items.Add("Open " + Title, null, delegate { Show(); });
    menu.Items.Add("Hide", null, delegate { Hide(); });
    tray.ContextMenuStrip = menu;
    tray.Visible = true;
    try { lastSeq = File.ReadAllText(CmdFile).Trim(); } catch { }
    timer = new System.Windows.Forms.Timer();
    timer.Interval = 150;
    timer.Tick += delegate { Tick(); };
    timer.Start();
    Note(true);
  }

  // (JSON by hand: quotes and backslashes as character codes, so nothing here needs escaping twice)
  static readonly string Q = ((char)34).ToString(), B = ((char)92).ToString();
  static string Js(string s) {
    return Q + (s ?? "").Replace(B, B + B).Replace(Q, B + Q).Replace((char)10, ' ').Replace((char)13, ' ') + Q;
  }
  static string Pair(string k, string v) { return Q + k + Q + ":" + v; }
  public void Note(bool ok) {
    try {
      long at = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
      string json = "{" + Pair("ok", ok ? "true" : "false") + "," + Pair("pid", Process.GetCurrentProcess().Id.ToString()) + "," + Pair("at", at.ToString()) +
        "," + Pair("hotkey", Js(Hotkey)) + "," + Pair("hotkeyWhy", Js(HotkeyWhy)) + "," + Pair("visible", Visible() ? "true" : "false") +
        (quitting ? "," + Pair("quit", "true") : "") + (Err != "" ? "," + Pair("err", Js(Err)) : "") +
        "," + Pair("window", Js((win == IntPtr.Zero ? "none" : (Alive() ? "alive" : "gone") + (Alive() && IsWindowVisible(win) ? " shown" : "") + (Alive() && IsIconic(win) ? " minimised" : "")) +
          (waitingSince != DateTime.MinValue ? " waiting" : "") + " " + Spot().ToString())) +
        "," + Pair("browser", Js(Browser)) + "," + Pair("placed", Js(Placed)) + "}";
      File.WriteAllText(StatusFile + ".tmp", json);
      if (File.Exists(StatusFile)) File.Delete(StatusFile);
      File.Move(StatusFile + ".tmp", StatusFile);
    } catch { }
  }

  string PageUrl() { try { string u = File.ReadAllText(UrlFile).Trim(); if (u != "") return u; } catch { } return Url ?? ""; }
  bool Alive() { return win != IntPtr.Zero && IsWindow(win); }
  bool Visible() { return Alive() && IsWindowVisible(win) && !IsIconic(win); }

  Rectangle Spot() {
    Rectangle wa = Screen.PrimaryScreen.WorkingArea;
    int w = Math.Min(W, wa.Width - 20), h = Math.Min(H, wa.Height - 20);
    int x = wa.Right - w - 10;
    int y = Where == "corner" ? wa.Bottom - h - 12 : wa.Top + (wa.Height - h) / 2;
    return new Rectangle(x, y, w, h);
  }

  // the app window: Edge, Chrome or Brave, found by its title (the page's) once it has loaded
  // (only a visible one, while waiting for a new window: the browser keeps hidden helper windows with
  // the same title)
  IntPtr FindWindow(bool visibleOnly) { return FindWindow(visibleOnly, false); }
  IntPtr FindWindow(bool visibleOnly, bool ours) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() != "Chrome_WidgetWin_1") return true;
      if (visibleOnly && !IsWindowVisible(h)) return true;
      if (ours && (GetWindowLong(h, -20) & 0x80) == 0) return true; // (one this panel made a tool window)
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      string tt = t.ToString();
      // (a page can add to its title, like "Song name \u00B7 hum" while a song plays)
      if (tt == Title || tt.EndsWith(" \u00B7 " + Title)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  IntPtr styled = IntPtr.Zero;
  void Place(bool front) {
    Rectangle r = Spot();
    if (styled != win) {
      // a tool window: no taskbar button, not in Alt+Tab (it's a panel, not another app). Windows only
      // takes that in while the window is hidden, so: hide, change, then show it again below
      ShowWindow(win, 0);
      int ex = GetWindowLong(win, -20);
      SetWindowLong(win, -20, (ex | 0x80) & ~0x40000);
      styled = win;
    }
    SetWindowPos(win, new IntPtr(-1), r.X, r.Y, r.Width, r.Height, (uint)(0x0040 | (front ? 0 : 0x0010)));
    ShowWindow(win, front ? 5 : 4);
    if (front) SetForegroundWindow(win);
    Placed = (IsWindowVisible(win) ? "shown" : "not shown") + " after placing at " + DateTime.Now.ToString("HH:mm:ss");
  }
  public string Placed = "";

  public void Show() {
    string u = PageUrl();
    if (u == "") { Err = "no page to show yet"; return; }
    if (!Alive()) {
      // (one left from before this program started again: it's the panel's)
      IntPtr already = FindWindow(true);
      if (already == IntPtr.Zero) already = FindWindow(false, true); // (hidden, but the panel's: hum may be playing in it)
      if (already != IntPtr.Zero) { win = already; if (loaded == "") loaded = u; }
    }
    if (Alive() && u == loaded) { Place(true); Note(true); return; }
    if (Alive()) { PostMessage(win, 0x0010, IntPtr.Zero, IntPtr.Zero); win = IntPtr.Zero; }
    if (Browser == null || Browser == "") { Err = "no Edge, Chrome or Brave here"; Process.Start(u); return; }
    Rectangle r = Spot();
    var psi = new ProcessStartInfo(Browser, "--app=" + u + " --window-size=" + r.Width + "," + r.Height + " --window-position=" + r.X + "," + r.Y + " --no-first-run --no-default-browser-check");
    psi.UseShellExecute = false;
    Process.Start(psi);
    loaded = u;
    waitingSince = DateTime.UtcNow;
  }

  public void Hide() {
    waitingSince = DateTime.MinValue;
    if (Visible()) ShowWindow(win, 0);
    Note(true);
  }

  public void Toggle() { if (Visible()) Hide(); else Show(); }

  void Tick() {
    try {
      if (waitingSince != DateTime.MinValue) {
        IntPtr h = FindWindow(true);
        if (h != IntPtr.Zero) { win = h; waitingSince = DateTime.MinValue; Place(true); Note(true); }
        else if ((DateTime.UtcNow - waitingSince).TotalSeconds > 20) { waitingSince = DateTime.MinValue; Err = "the window didn't appear"; }
      }
      string c = "";
      try { c = File.ReadAllText(CmdFile).Trim(); } catch { }
      if (c != "" && c != lastSeq) {
        lastSeq = c;
        string[] parts = c.Split(' ');
        string what = parts.Length > 1 ? parts[1] : "";
        if (what == "show") Show();
        else if (what == "hide") Hide();
        else if (what == "toggle") Toggle();
        else if (what == "reload") { loaded = ""; if (Visible()) Show(); }
        else if (what == "size" && parts.Length > 4) { W = int.Parse(parts[2]); H = int.Parse(parts[3]); Where = parts[4]; if (Visible()) Place(false); }
        else if (what == "quit") { Quit(); return; }
      }
      if (++beat % 12 == 0) Note(true);
    } catch (Exception e) { Err = e.Message; Note(false); }
  }

  public void Quit() {
    quitting = true;
    Note(false);
    timer.Stop();
    tray.Visible = false;
    tray.Dispose();
    try { UnregisterHotKey(keys.Handle, 1); keys.DestroyHandle(); } catch { }
    ExitThread();
  }
}
'@
}
# one panel per app: a second copy steps aside (exit code 3)
$made = $false
$mutex = New-Object System.Threading.Mutex($true, ('Local\dpatel7-panel-' + $cfg.app), [ref]$made)
if (-not $made) { exit 3 }
$browser = ''
foreach ($rel in @('Microsoft\Edge\Application\msedge.exe', 'Google\Chrome\Application\chrome.exe', 'BraveSoftware\Brave-Browser\Application\brave.exe')) {
  foreach ($b in @([Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:ProgramFiles, $env:LOCALAPPDATA)) {
    if (-not $browser -and $b -and (Test-Path -LiteralPath (Join-Path $b $rel))) { $browser = Join-Path $b $rel }
  }
}
$key = $cfg.winKey
$mods = 0; $vk = 0
if ($key) { $mods = [uint32]$key.mods; $vk = [uint32]$key.vk }
[System.Windows.Forms.Application]::EnableVisualStyles()
$p = New-Object DPPanel($cfg.app, $cfg.title, $cfg.tooltip, $browser, '', $cfg.urlFile, $cfg.cmdFile, $cfg.statusFile, $cfg.icon, [int]$cfg.width, [int]$cfg.height, $cfg.where, $mods, $vk)
if ($cfg.showAtStart) { $p.Show() }
[System.Windows.Forms.Application]::Run($p)
$mutex.ReleaseMutex()
`;

// ── the panel program (JavaScript for Automation) ──
const HOST = String.raw`
ObjC.import('Cocoa');
ObjC.import('WebKit');
var cfg, panel, web, fx, item, target, loaded = '', lastSeq = '', beat = 0, hotkey = 'none', hotkeyWhy = '', keepTarget, monitor;
function readText(p) { var s = $.NSString.stringWithContentsOfFileEncodingError($(p), $.NSUTF8StringEncoding, null); return s.isNil() ? '' : ObjC.unwrap(s); }
function writeText(p, t) { $(t).writeToFileAtomicallyEncodingError($(p), true, $.NSUTF8StringEncoding, null); }
function note(o) { try { o.pid = $.NSProcessInfo.processInfo.processIdentifier; o.at = Date.now(); o.hotkey = hotkey; o.hotkeyWhy = hotkeyWhy; o.visible = !!(panel && panel.isVisible); writeText(cfg.statusFile, JSON.stringify(o)); } catch (e) {} }
function pageUrl() { var u = readText(cfg.urlFile).trim(); return u || cfg.url || ''; }
// where it sits: the middle of the right edge ('side'), or tucked in the bottom right corner ('corner')
function place(animate) {
  var scr = $.NSScreen.mainScreen;
  if (scr.isNil()) return;
  var vf = scr.visibleFrame;
  var w = cfg.width, h = Math.min(cfg.height, vf.size.height - 20);
  var x = vf.origin.x + vf.size.width - w - 10;
  var y = cfg.where === 'corner' ? vf.origin.y + 12 : vf.origin.y + Math.round((vf.size.height - h) / 2);
  if (animate && panel.isVisible) { panel.setFrameDisplayAnimate($.NSMakeRect(x, y, w, h), true, true); return; }
  panel.setFrameDisplay($.NSMakeRect(x, y, w, h), true);
  fx.setFrame($.NSMakeRect(0, 0, w, h));
  web.setFrame($.NSMakeRect(0, 0, w, h));
}
function js(code) { try { web.evaluateJavaScriptCompletionHandler($(code), null); } catch (e) {} }
function show() {
  place();
  var u = pageUrl();
  if (!u) return;
  if (u !== loaded) { web.loadRequest($.NSURLRequest.requestWithURL($.NSURL.URLWithString($(u)))); loaded = u; }
  else js('window.panelShown && window.panelShown()');
  panel.makeKeyAndOrderFront(null);
  panel.makeFirstResponder(web);
  note({ ok: true });
}
function hide() { if (panel.isVisible) { panel.orderOut(null); js('window.panelHidden && window.panelHidden()'); } note({ ok: true }); }
function toggle() { if (panel.isVisible) hide(); else show(); }
// light or dark, from pca's setting (auto: like the Mac). The page inside follows the panel.
var lastLook = null;
function look() {
  if (!cfg.lookFile || !panel) return;
  var v = readText(cfg.lookFile).trim();
  if (v === lastLook) return;
  lastLook = v;
  var name = v === 'light' ? 'NSAppearanceNameAqua' : v === 'dark' ? 'NSAppearanceNameDarkAqua' : '';
  try { panel.setAppearance(name ? $.NSAppearance.appearanceNamed($(name)) : null); } catch (e) {}
}
function tick() {
  try {
    var c = readText(cfg.cmdFile).trim();
    if (c && c !== lastSeq) {
      lastSeq = c;
      var parts = c.split(' '), what = parts[1] || '';
      if (what === 'size') { cfg.width = Number(parts[2]) || cfg.width; cfg.height = Number(parts[3]) || cfg.height; cfg.where = parts[4] || 'side'; if (panel.isVisible) place(true); }
      else if (what === 'show') show(); else if (what === 'hide') hide(); else if (what === 'toggle') toggle(); else if (what === 'reload') { loaded = ''; if (panel.isVisible) show(); } else if (what === 'quit') { note({ ok: false, quit: true }); $.NSApplication.sharedApplication.terminate(null); }
    }
    if (++beat % 12 === 0) { note({ ok: true }); look(); }
  } catch (e) { note({ ok: false, err: String(e) }); }
}
function claimHotkey() {
  if (!cfg.hotkey) { hotkeyWhy = 'no key combo set'; return; }
  try {
    ObjC.import('Carbon');
    if (typeof $.RegisterEventHotKey !== 'function' && typeof $.RegisterEventHotKey !== 'object') { hotkeyWhy = 'RegisterEventHotKey is not reachable from here'; return; }
    var ref = Ref();
    var st = $.RegisterEventHotKey(cfg.hotkey.code, cfg.hotkey.mods, { signature: 0x44503750, id: 1 }, $.GetApplicationEventTarget(), 0, ref);
    if (st !== 0) { hotkeyWhy = 'macOS said ' + st + ' (another app may use that key combo)'; return; }
    // with no Carbon handler, a hot key arrives as a "system defined" event, subtype 6
    monitor = $.NSEvent.addLocalMonitorForEventsMatchingMaskHandler(1 << 14, function (ev) {
      try { if (ev.subtype === 6) { toggle(); return null; } } catch (e) {}
      return ev;
    });
    hotkey = 'carbon';
  } catch (e) { hotkeyWhy = String(e); }
}
function run(argv) {
  cfg = JSON.parse(readText(argv[0]));
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(1); // an accessory: no Dock icon
  ObjC.registerSubclass({
    name: 'DPPanelTarget' + cfg.app.replace(/[^A-Za-z0-9]/g, ''),
    methods: {
      'toggle:': { types: ['void', ['id']], implementation: function (s) { try { toggle(); } catch (e) { note({ ok: false, err: String(e) }); } } },
      'tick:': { types: ['void', ['id']], implementation: function (t) { tick(); } },
    },
  });
  target = $['DPPanelTarget' + cfg.app.replace(/[^A-Za-z0-9]/g, '')].alloc.init;
  // the panel: titled (so it can take typing) but with no visible title bar; it doesn't make its app active
  var rect = $.NSMakeRect(0, 0, cfg.width, cfg.height);
  panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(rect, 1 | 128 | 32768, 2, false);
  panel.setTitlebarAppearsTransparent(true);
  panel.setTitleVisibility(1);
  panel.setTitle($(cfg.title || cfg.app));
  [0, 1, 2].forEach(function (b) { var x = panel.standardWindowButton(b); if (!x.isNil()) x.setHidden(true); });
  panel.setLevel(3);                      // floats over other windows
  panel.setCollectionBehavior(1 | 256);   // on every Space, and next to full-screen apps
  panel.setHidesOnDeactivate(false);
  panel.setFloatingPanel(true);
  panel.setBecomesKeyOnlyIfNeeded(false);
  panel.setReleasedWhenClosed(false);
  panel.setOpaque(false);
  panel.setBackgroundColor($.NSColor.clearColor);
  fx = $.NSVisualEffectView.alloc.initWithFrame(rect);
  fx.setMaterial(cfg.material || 6);       // the popover glass; light or dark with the Mac
  fx.setBlendingMode(0);
  fx.setState(1);
  fx.setAutoresizingMask(18);
  var conf = $.WKWebViewConfiguration.alloc.init;
  try { conf.preferences.setValueForKey(true, 'developerExtrasEnabled'); } catch (e) {}
  try { conf.setMediaTypesRequiringUserActionForPlayback(0); } catch (e) {}
  web = $.WKWebView.alloc.initWithFrameConfiguration(rect, conf);
  try { web.setValueForKey(false, 'drawsBackground'); } catch (e) {}
  web.setAutoresizingMask(18);
  fx.addSubview(web);
  panel.setContentView(fx);
  // the menu bar icon
  item = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1);
  var img = $.NSImage.alloc.initWithContentsOfFile($(cfg.icon));
  if (!img.isNil()) { img.setSize($.NSMakeSize(18, 18)); item.button.setImage(img); } else item.button.setTitle($(cfg.title || cfg.app));
  item.button.setToolTip($(cfg.tooltip || cfg.title || cfg.app));
  item.button.setTarget(target);
  item.button.setAction('toggle:');
  claimHotkey();
  lastSeq = readText(cfg.cmdFile).trim(); // don't replay an old request
  keepTarget = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.15, target, 'tick:', null, true);
  look();
  note({ ok: true, started: true });
  if (cfg.showAtStart) show();
  app.run;
}
`;

module.exports = function Panel({ app, home, title = app, width = 380, height = 600, icon = null, hotkey = null, tooltip = '', material = 6, script = path.join(__dirname, '..', 'bin', `${app}.js`) }) {
  const Mac = require('./macos')({ app, label: `dev.dpatel7.${app}.panel`, home });
  const dir = () => (typeof home === 'function' ? home() : home);
  const files = () => ({
    host: path.join(dir(), 'panel-host.js'), conf: path.join(dir(), 'panel.json'), icon: path.join(dir(), 'panel-icon.png'),
    url: path.join(dir(), 'panel-url'), cmd: path.join(dir(), 'panel-cmd'), status: path.join(dir(), 'panel-status.json'),
  });

  /** Tell the panel which page to show (call when the app's server starts: its port can change). */
  function setUrl(url) { const f = files(); fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(f.url, url); }

  /** Write the panel program and start it at login. Returns { ok, why }. */
  function setUp({ url, combo = hotkey, showAtStart = false, size = null } = {}) {
    if (!MAC && !WIN) return { ok: false, why: 'The side panel is for Macs and Windows.' };
    const f = files();
    fs.mkdirSync(dir(), { recursive: true });
    const before = (() => { try { return fs.readFileSync(f.host, 'utf8'); } catch { return ''; } })();
    fs.writeFileSync(f.host, WIN ? WIN_HOST : HOST);
    if (icon) fs.writeFileSync(f.icon, png(icon.grid, icon.ink, { scale: 2, size: 36 }));
    if (url) setUrl(url);
    const key = combo ? carbonKey(combo) : null;
    const sz = size || {};
    let was = {};
    try { was = JSON.parse(fs.readFileSync(f.conf, 'utf8')); } catch { /* new */ }
    const conf = { app, title, width: sz.width || width, height: sz.height || height, where: sz.where || 'side', material, tooltip: tooltip || title, icon: f.icon, urlFile: f.url, cmdFile: f.cmd, statusFile: f.status, hotkey: key, winKey: combo ? winKey(combo) : null, showAtStart, lookFile: require('./look').file() };
    fs.writeFileSync(f.conf, JSON.stringify(conf, null, 1));
    if (!WIN) return Mac.startAgent({ program: ['/usr/bin/osascript', '-l', 'JavaScript', f.host, f.conf], keepAlive: true, interactive: true });
    // Windows: a node helper, started at login, keeps the PowerShell panel running
    if (status().running) {
      // (it's running: a new program or a new key combo needs a fresh start; its helper starts it again)
      if (before !== WIN_HOST || JSON.stringify(was.winKey) !== JSON.stringify(conf.winKey) || was.title !== conf.title) send('quit');
      return Mac.startAgent({ args: ['__panel'], script, keepAlive: true, spawnNow: false });
    }
    return Mac.startAgent({ args: ['__panel'], script, keepAlive: true });
  }

  /** Windows: the helper that keeps the panel program running (`<app> __panel`, started at login). */
  async function supervise() {
    const { spawn } = require('child_process');
    const f = files();
    const log = path.join(dir(), 'panel.log');
    const say = (t) => { try { fs.appendFileSync(log, `${new Date().toISOString()}  ${t}\n`); } catch { /* no log */ } };
    const boot = "$s = [IO.File]::ReadAllText($env:PANEL_HOST); & ([ScriptBlock]::Create($s))";
    let quick = 0;
    for (;;) {
      if (!fs.existsSync(f.host) || !fs.existsSync(f.conf)) return; // (turned off)
      const began = Date.now();
      const code = await new Promise((resolve) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(boot, 'utf16le').toString('base64')],
          { env: { ...process.env, PANEL_HOST: f.host, PANEL_CONF: f.conf }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let err = '';
        child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
        child.on('error', (e) => { say(`couldn't start PowerShell: ${e.message}`); resolve(-1); });
        child.on('exit', (c) => { if (err.trim()) say(err.trim()); resolve(c); });
      });
      if (code === 3) return; // another one is running already
      if (Date.now() - began < 20000) quick++; else quick = 0;
      if (quick >= 5) { say('the panel keeps stopping; giving up until the next login (or: ' + app + ' on)'); return; }
      await new Promise((r) => setTimeout(r, 1000 * quick + 500));
    }
  }

  /** Is the panel program running? → { running, hotkey, hotkeyWhy, visible, err } */
  function status() {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(files().status, 'utf8')); } catch { return { running: false }; }
    return { ...s, running: !!s.at && Date.now() - s.at < 6000 && !s.quit };
  }

  let seq = 0;
  function send(what) { const f = files(); fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(f.cmd, `${Date.now()}-${process.pid}-${++seq} ${what}`); }

  /** Show the panel; resolves true if the panel program did (false: use the window instead). */
  async function show() {
    if ((!MAC && !WIN) || !status().running) return false;
    send('show');
    for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 120)); if (status().visible) return true; }
    return status().running;
  }
  /** Change the panel's size and where it sits ('side' or 'corner'). Remembered when it starts again. */
  function resize({ width: w = width, height: h = height, where = 'side' } = {}) {
    w = Math.round(w); h = Math.round(h);
    const f = files();
    try {
      const c = JSON.parse(fs.readFileSync(f.conf, 'utf8'));
      Object.assign(c, { width: w, height: h, where });
      fs.writeFileSync(f.conf, JSON.stringify(c, null, 1));
    } catch { /* not set up yet */ }
    if (MAC || WIN) send(`size ${w} ${h} ${where}`);
  }

  /** After an update: if the panel program on disk is an older one, swap in this one (it restarts by itself). */
  function upgrade() {
    const f = files();
    let old = null;
    try { old = fs.readFileSync(f.host, 'utf8'); } catch { return false; }
    const now = WIN ? WIN_HOST : HOST;
    if (old === now) return false;
    fs.writeFileSync(f.host, now);
    if (status().running) send('quit'); // it's kept running, so it starts again with the new program
    return true;
  }

  const hide = () => send('hide');
  const toggle = () => send('toggle');
  const reload = () => send('reload');

  /** The fallback: the same page in a narrow app window at the right of the screen. */
  function openSide(url) {
    let x = null, y = 40;
    if (MAC) {
      const r = Mac.jxa("ObjC.import('AppKit'); var f = $.NSScreen.mainScreen.visibleFrame; JSON.stringify({ w: f.size.width, h: f.size.height })", [], 4000);
      try { const s = JSON.parse(r.out); x = Math.round(s.w - width - 12); y = Math.max(30, Math.round((s.h - height) / 2)); } catch { /* the browser decides */ }
    }
    return require('./open').openWindow(url, { width, height, x, y });
  }

  function tearDown() {
    if (!MAC && !WIN) return;
    const wasRunning = WIN && status().running;
    send('quit');
    Mac.stopAgent();
    if (wasRunning) {
      // (no launchd on Windows to stop it: wait for the panel program to read "quit" before its files go)
      const nap = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 30 && status().running; i++) Atomics.wait(nap, 0, 0, 100);
    }
    const f = files();
    for (const k of ['host', 'conf', 'icon', 'status', 'cmd']) fs.rmSync(f[k], { force: true });
  }

  return { setUp, setUrl, status, show, hide, toggle, reload, resize, upgrade, openSide, tearDown, supervise, files, HOST };
};
module.exports.png = png;
module.exports.carbonKey = carbonKey;
module.exports.winKey = winKey;
module.exports.HOST = HOST;
module.exports.WIN_HOST = WIN_HOST;
