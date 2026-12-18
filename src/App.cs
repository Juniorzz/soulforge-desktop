// SoulForge Desktop: a small always-on window for SoulForge Idle that loads the optimizer userscript.
//
// Built on WebView2 (the Edge engine already part of Windows) instead of Electron: the page renders with the
// same Chromium engine, but the app is a tiny exe instead of a ~180 MB bundled browser.
// Written for the C# 5 compiler that ships with .NET Framework (no SDK needed): see build.ps1.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace SoulForgeDesktop
{
    static class Program
    {
        public const string AppName = "SoulForge Desktop";
        public const string GameUrl = "https://jogar.soulforgeidle.com/";

        // ---- accounts. Each account is a profile: its own browser data (sign-in, settings), window, tray icon and
        // process. "" is the main account and keeps the original paths, so existing sign-ins carry over.
        public static string Profile = "";
        public static string ProfileLabel { get { return Label(Profile); } }
        // ---- tabs: every open account is a tab in the title bar. Shared files in RootData:
        //   tabs-labels.txt  "profile<TAB>name" per line (display names; the folder name never changes)
        //   tabs-pos.txt     where the window is, so the next tab opens in the same spot
        //   tabs-ver.txt     touched when a tab opens, closes or is renamed (other windows watch it: no polling)
        public static string RootDataDir { get { return RootData; } }
        static string LabelsPath { get { return Path.Combine(RootData, "tabs-labels.txt"); } }
        public static string TabPosPath { get { return Path.Combine(RootData, "tabs-pos.txt"); } }
        static Dictionary<string, string> labels;
        static DateTime labelsStamp;
        static void LoadLabels()
        {
            DateTime t = DateTime.MinValue;
            try { if (File.Exists(LabelsPath)) t = File.GetLastWriteTimeUtc(LabelsPath); } catch { }
            if (labels != null && t == labelsStamp) return;
            labelsStamp = t; labels = new Dictionary<string, string>();
            try
            {
                foreach (var line in File.ReadAllLines(LabelsPath, Encoding.UTF8))
                {
                    int i = line.IndexOf('\t');
                    if (i >= 0 && line.Length > i + 1) labels[line.Substring(0, i)] = line.Substring(i + 1);
                }
            }
            catch { }
        }
        public static string Label(string p)
        {
            LoadLabels();
            string l;
            return labels.TryGetValue(p, out l) && l.Trim().Length > 0 ? l : (p.Length == 0 ? "Main" : p);
        }
        public static void SetLabel(string p, string l)
        {
            LoadLabels();
            l = (l ?? "").Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ').Trim();
            if (l.Length > 24) l = l.Substring(0, 24);
            if (l.Length == 0 || l == (p.Length == 0 ? "Main" : p)) labels.Remove(p); else labels[p] = l;
            try
            {
                Directory.CreateDirectory(RootData);
                var sb = new StringBuilder();
                foreach (var kv in labels) sb.Append(kv.Key).Append('\t').Append(kv.Value).Append("\r\n");
                File.WriteAllText(LabelsPath, sb.ToString(), Encoding.UTF8);
            }
            catch { }
            TouchTabs();
        }
        /// <summary>Account tabs open in this session (tabs-open.txt): restored as tabs when the app starts again. A tab

        /// leaves the list only when you close it with its ×; quitting the app (or a restart) keeps them all.</summary>

        public static List<string> OpenTabs()

        {

            var l = new List<string>();

            try { foreach (var s in File.ReadAllLines(Path.Combine(RootData, "tabs-open.txt"))) { string p = s.Trim() == "Main" ? "" : s.Trim(); if ((p.Length == 0 || ValidName(p)) && !l.Contains(p)) l.Add(p); } } catch { }

            return l;

        }

        public static void RememberTab(string p, bool open)

        {

            try

            {

                var l = OpenTabs();

                if (open && !l.Contains(p)) l.Add(p); else if (!open) l.Remove(p); else return;

                Directory.CreateDirectory(RootData);

                File.WriteAllLines(Path.Combine(RootData, "tabs-open.txt"), l.ConvertAll(x => x.Length == 0 ? "Main" : x).ToArray());

            }

            catch { }

        }

        /// <summary>The tab you were on (tabs-active.txt): the app reopens on it.</summary>


        public static string ActiveTab() { try { string s = File.ReadAllText(Path.Combine(RootData, "tabs-active.txt")).Trim(); return s == "Main" ? "" : s; } catch { return null; } }


        public static void SetActiveTab(string p) { try { Directory.CreateDirectory(RootData); File.WriteAllText(Path.Combine(RootData, "tabs-active.txt"), p.Length == 0 ? "Main" : p); } catch { } }


        public static void TouchTabs() { try { Directory.CreateDirectory(RootData); File.WriteAllText(Path.Combine(RootData, "tabs-ver.txt"), DateTime.UtcNow.Ticks.ToString()); } catch { } }
        public static string TabEventFor(string p) { return "SoulForgeDesktop.Tab" + Suffix(p); }
        public static string TabAwayEventFor(string p) { return "SoulForgeDesktop.TabAway" + Suffix(p); }
        public static bool Signal(string name) { try { using (var ev = EventWaitHandle.OpenExisting(name)) ev.Set(); return true; } catch { return false; } }
        public static string ArgName(string p) { return p.Length == 0 ? "Main" : p; }
        // Outside AppData on purpose: Windows redirects AppData writes of apps started from packaged apps (e.g. launched
        // from inside another app) into that app's private copy, so a shortcut and such a launch saw different logins.
        static readonly string RootData = InitRoot();
        // One random id per PC, shared by every account on it (each account's browser profile is separate, so the
        // optimizer can't make one itself). It is only a random code: nothing about the PC is in it. The optimizer
        // sends it with the account's settings, so the app's creator can count accounts per PC.
        static string machineId;
        public static string MachineId()
        {
            if (machineId != null) return machineId;
            string f = Path.Combine(RootData, "machine.id");
            for (int i = 0; i < 3 && machineId == null; i++)
            {
                try
                {
                    string t = File.Exists(f) ? File.ReadAllText(f).Trim() : "";
                    if (Regex.IsMatch(t, "^[0-9a-f]{24}$")) { machineId = t; break; }
                    var b = new byte[12];
                    using (var rng = new System.Security.Cryptography.RNGCryptoServiceProvider()) rng.GetBytes(b);
                    string id = BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
                    using (var w = new FileStream(f, FileMode.CreateNew, FileAccess.Write)) { var d = Encoding.ASCII.GetBytes(id); w.Write(d, 0, d.Length); }
                    machineId = id;
                }
                catch (IOException) { Thread.Sleep(100); } // another account wrote it first: read theirs
                catch { break; }
            }
            return machineId ?? "";
        }
        static string InitRoot()
        {
            string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".soulforge-desktop");
            string old = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SoulForgeDesktop");
            try
            {
                // one-time move: an older install kept everything in AppData\Local\SoulForgeDesktop (copied, never deleted)
                if (!Directory.Exists(root) && Directory.Exists(old)) CopyDir(old, root);
                Directory.CreateDirectory(root);
                try { var di = new DirectoryInfo(root); di.Attributes |= FileAttributes.Hidden; } catch { }
            }
            catch { }
            return root;
        }
        static void CopyDir(string from, string to)
        {
            Directory.CreateDirectory(to);
            foreach (var f in Directory.GetFiles(from)) { try { File.Copy(f, Path.Combine(to, Path.GetFileName(f)), false); } catch { } }
            foreach (var d in Directory.GetDirectories(from)) CopyDir(d, Path.Combine(to, Path.GetFileName(d)));
        }
        static readonly string RootSettings = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "SoulForgeDesktop");
        public static string DataDirFor(string p) { return p.Length == 0 ? RootData : Path.Combine(RootData, "profiles", p); }
        public static string SettingsFor(string p) { return Path.Combine(RootSettings, p.Length == 0 ? "settings.txt" : "settings-" + p + ".txt"); }
        public static string DataDir { get { return DataDirFor(Profile); } }
        public static string AccountsDir { get { return Path.Combine(RootData, "accounts"); } }
        static string Suffix(string p) { return p.Length == 0 ? "" : "." + p; }
        public static string ShowEventFor(string p) { return "SoulForgeDesktop.Show" + Suffix(p); }
        // Clean exit from outside (build script, updates). Never kill the app: the engine writes the game's
        // local storage (where your sign-in lives) to disk lazily, and a hard kill loses the latest writes.
        public static string QuitEventFor(string p) { return "SoulForgeDesktop.Quit" + Suffix(p); }
        public static string RunValueFor(string p) { return "SoulForgeDesktop" + (p.Length == 0 ? "" : "-" + p); }
        static readonly Regex NameRx = new Regex(@"^[A-Za-z0-9][A-Za-z0-9 _-]{0,23}$");
        public static bool ValidName(string n) { return n != null && NameRx.IsMatch(n) && !n.Equals("Main", StringComparison.OrdinalIgnoreCase); }

        /// <summary>Main + every profile folder, main first.</summary>
        public static List<string> ListProfiles()
        {
            var l = new List<string> { "" };
            try { foreach (var d in Directory.GetDirectories(Path.Combine(RootData, "profiles"))) { string n = Path.GetFileName(d); if (ValidName(n)) l.Add(n); } } catch { }
            return l;
        }
        public static bool IsRunning(string p)
        {
            try { using (EventWaitHandle.OpenExisting(ShowEventFor(p))) return true; } catch { return false; }
        }
        public static void Launch(string p, bool tray) { Launch(p, tray, null, false); }
        /// <summary>tabFrom: the account whose tab opened this one (the new window takes its place and size).</summary>
        public static bool StartMin; // --min: open minimized on the taskbar
        public static void Launch(string p, bool tray, string tabFrom, bool isNew) { Launch(p, tray, tabFrom, isNew, false); }
        public static void Launch(string p, bool tray, string tabFrom, bool isNew, bool min)
        {
            string a = (p.Length == 0 ? "" : "--profile \"" + p + "\"") + (tray ? " --tray" : "") +
                       (tabFrom != null ? " --tabfrom \"" + ArgName(tabFrom) + "\"" : "") + (isNew ? " --new" : "") + (min ? " --min" : "");
            try { Process.Start(Application.ExecutablePath, a.Trim()); } catch { }
        }

        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SetCurrentProcessExplicitAppUserModelID(string id);

        [STAThread]
        static void Main(string[] args)
        {
            int pi = Array.IndexOf(args, "--profile");
            if (pi >= 0 && pi + 1 < args.Length)
            {
                string n = args[pi + 1].Trim();
                if (n.Length == 0 || n.Equals("Main", StringComparison.OrdinalIgnoreCase)) n = ""; // the main account
                else if (!ValidName(n)) { Dialog.Error("Unknown account name", "\"" + n + "\" isn't a valid account name. Names use letters, numbers, spaces, - or _ (up to 24)."); return; }
                Profile = n;
            }
            if (Environment.GetEnvironmentVariable("SFD_PREVIEW") != null && Array.IndexOf(args, "--preview-dialogs") >= 0)
            {
                Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
                try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
                Dialog.Preview(); MainForm.PreviewTray(Environment.GetEnvironmentVariable("SFD_PREVIEW")); return;
            }
            if (Array.IndexOf(args, "--quit") >= 0)
            {
                // --quit alone closes every running account (the build needs that); with --profile, just that one
                foreach (var p in pi >= 0 ? new List<string> { Profile } : ListProfiles())
                    try { using (var ev = EventWaitHandle.OpenExisting(QuitEventFor(p))) ev.Set(); } catch { }
                return;
            }
            MainForm.WaitForOldCopies(args); // started by an update: let the old copies close first
            bool first;
            using (var mutex = new Mutex(true, "SoulForgeDesktop.SingleInstance" + Suffix(Profile), out first))
            {
                if (!first)
                {
                    // this account is already open: show its window (as a tab, in place, when a tab asked), then leave
                    if (Array.IndexOf(args, "--tabfrom") < 0 || !Signal(TabEventFor(Profile))) Signal(ShowEventFor(Profile));
                    return;
                }
                // crisp pixel art on high-DPI screens: per-monitor v2, with a fallback for older Windows
                try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { try { SetProcessDPIAware(); } catch { } }
                // Own taskbar identity: the taskbar then takes the icon from our window instead of a stale
                // per-path entry in the Windows icon cache (that is how the old icon kept showing).
                try { SetCurrentProcessExplicitAppUserModelID("SoulForge.Desktop"); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                bool startHidden = Array.IndexOf(args, "--tray") >= 0; // a background tab: runs hidden behind the front one
                StartMin = Array.IndexOf(args, "--min") >= 0;
                int ti = Array.IndexOf(args, "--tabfrom");
                string tabFrom = ti >= 0 && ti + 1 < args.Length ? args[ti + 1].Trim() : null;
                if (tabFrom != null && tabFrom.Equals("Main", StringComparison.OrdinalIgnoreCase)) tabFrom = "";
                Application.Run(new MainForm(startHidden, tabFrom, Array.IndexOf(args, "--new") >= 0));
                GC.KeepAlive(mutex);
            }
        }
    }

    /// <summary>Tiny key=value settings file in %APPDATA%. Read once, written on change.</summary>
    class Settings
    {
        readonly string path;
        readonly Dictionary<string, string> v = new Dictionary<string, string>();
        public Settings(string path)
        {
            this.path = path;
            try
            {
                foreach (var line in File.ReadAllLines(path))
                {
                    int i = line.IndexOf('=');
                    if (i > 0) v[line.Substring(0, i)] = line.Substring(i + 1);
                }
            }
            catch { }
        }
        public bool Bool(string k, bool d) { string s; return v.TryGetValue(k, out s) ? s == "1" : d; }
        public int Int(string k, int d) { string s; int n; return v.TryGetValue(k, out s) && int.TryParse(s, out n) ? n : d; }
        public void Set(string k, object val)
        {
            v[k] = val is bool ? ((bool)val ? "1" : "0") : Convert.ToString(val);
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                var sb = new StringBuilder();
                foreach (var kv in v) sb.Append(kv.Key).Append('=').Append(kv.Value).Append("\r\n");
                File.WriteAllText(path, sb.ToString());
            }
            catch { }
        }
    }

    /// <summary>
    /// App-themed dialogs (replace the plain Windows message boxes): the game's dark palette, gold heading,
    /// themed title bar, a clear primary button (red for destructive actions), Enter/Esc keys, sized to the text.
    /// </summary>
    static class Dialog
    {
        public static readonly Color Bg = Color.FromArgb(26, 22, 34), Panel = Color.FromArgb(18, 15, 24), Text = Color.FromArgb(233, 223, 207),
            Muted = Color.FromArgb(200, 186, 168), Gold = Color.FromArgb(243, 210, 140), Accent = Color.FromArgb(224, 160, 64),
            Line = Color.FromArgb(90, 70, 48), Danger = Color.FromArgb(214, 84, 72);

        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
        /// <summary>Native title bar in the game's colors (Windows 11); older Windows gets its dark mode.</summary>
        public static void ThemeTitleBar(IntPtr h)
        {
            int on = 1, caption = 0x00180F12 /* #120F18 */, text = 0x008CD2F3 /* #F3D28C */, border = 0x001C2C3A /* #3A2C1C */;
            try
            {
                if (DwmSetWindowAttribute(h, 20, ref on, 4) != 0) DwmSetWindowAttribute(h, 19, ref on, 4);
                DwmSetWindowAttribute(h, 35, ref caption, 4);
                DwmSetWindowAttribute(h, 36, ref text, 4);
                DwmSetWindowAttribute(h, 34, ref border, 4);
            }
            catch { }
        }

        class Themed : Form
        {
            protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); ThemeTitleBar(Handle); }
        }

        static Button MakeButton(string text, bool primary, bool danger)
        {
            var b = new Button { Text = text, FlatStyle = FlatStyle.Flat, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                                 Padding = new Padding(14, 4, 14, 4), Margin = new Padding(8, 0, 0, 0), Cursor = Cursors.Hand,
                                 Font = new Font("Segoe UI Semibold", 10f), UseVisualStyleBackColor = false };
            Color fill = primary ? (danger ? Danger : Accent) : Bg;
            b.BackColor = fill;
            b.ForeColor = primary ? (danger ? Color.White : Color.FromArgb(30, 22, 12)) : Text;
            b.FlatAppearance.BorderColor = primary ? fill : Line;
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.MouseOverBackColor = primary ? ControlPaint.Light(fill, 0.25f) : Color.FromArgb(44, 36, 52);
            b.FlatAppearance.MouseDownBackColor = primary ? ControlPaint.Dark(fill, 0.05f) : Color.FromArgb(56, 46, 64);
            return b;
        }

        /// <summary>Shows a dialog; returns the index of the button clicked (buttons[0] is primary), or -1 (Esc / closed).</summary>
        static int Run(string heading, string body, string[] buttons, bool danger, TextBox input)
        {
            using (var f = new Themed())
            {
                f.Text = Program.AppName;
                f.FormBorderStyle = FormBorderStyle.FixedDialog; f.MaximizeBox = false; f.MinimizeBox = false;
                f.StartPosition = FormStartPosition.CenterScreen; f.ShowInTaskbar = true; f.TopMost = true;
                f.AutoScaleMode = AutoScaleMode.Dpi; f.BackColor = Bg; f.ForeColor = Text; f.Font = new Font("Segoe UI", 10f);
                try { f.Icon = MainForm.AppIcon(new Size(256, 256)); } catch { }
                f.AutoSize = true; f.AutoSizeMode = AutoSizeMode.GrowAndShrink;

                var stack = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true,
                                                  Padding = new Padding(22, 18, 22, 6), BackColor = Bg };
                const int W = 420;
                stack.Controls.Add(new Label { Text = heading, AutoSize = true, MaximumSize = new Size(W, 0), ForeColor = danger ? Color.FromArgb(240, 140, 128) : Gold,
                                               Font = new Font("Segoe UI Semibold", 12.5f), Margin = new Padding(0, 0, 0, 8) });
                if (!string.IsNullOrEmpty(body))
                    stack.Controls.Add(new Label { Text = body, AutoSize = true, MaximumSize = new Size(W, 0), MinimumSize = new Size(W, 0),
                                                   ForeColor = Muted, Margin = new Padding(0, 0, 0, 12) });
                if (input != null)
                {
                    input.Width = W; input.BackColor = Panel; input.ForeColor = Text; input.BorderStyle = BorderStyle.FixedSingle;
                    input.Font = new Font("Segoe UI", 11f); input.Margin = new Padding(0, 0, 0, 12);
                    stack.Controls.Add(input);
                }
                var bar = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Dock = DockStyle.Bottom,
                                                Padding = new Padding(22, 12, 22, 14), BackColor = Panel };
                int result = -1;
                for (int i = 0; i < buttons.Length; i++)
                {
                    int idx = i;
                    var b = MakeButton(buttons[i], i == 0, danger);
                    b.Click += delegate { result = idx; f.Close(); };
                    bar.Controls.Add(b);
                    if (i == 0) f.AcceptButton = b;
                }
                // Esc / close = the last (cancel) button when there's a choice
                var esc = new Button { Size = new Size(0, 0), TabStop = false };
                esc.Click += delegate { result = -1; f.Close(); };
                f.Controls.Add(esc); f.CancelButton = esc;
                var root = new TableLayoutPanel { AutoSize = true, ColumnCount = 1, RowCount = 2, BackColor = Bg };
                root.Controls.Add(stack, 0, 0);
                bar.MinimumSize = new Size(W + 44, 0);
                root.Controls.Add(bar, 0, 1);
                f.Controls.Add(root);
                // destructive: focus starts on the safe choice
                f.Shown += delegate { if (input != null) input.Focus(); else if (danger && bar.Controls.Count > 1) bar.Controls[1].Focus(); };
                if (PreviewPath != null)
                {
                    // build check only (SFD_PREVIEW=folder): render off-screen to a PNG, never shown to anyone
                    f.StartPosition = FormStartPosition.Manual; f.Location = new Point(-5000, -5000); f.ShowInTaskbar = false; f.TopMost = false;
                    f.Shown += delegate
                    {
                        using (var bmp = new Bitmap(f.Width, f.Height)) { f.DrawToBitmap(bmp, new Rectangle(Point.Empty, f.Size)); bmp.Save(Path.Combine(PreviewPath, "dialog-" + (++previewN) + ".png")); }
                        f.Close();
                    };
                }
                f.ShowDialog();
                return result;
            }
        }

        static readonly string PreviewPath = Environment.GetEnvironmentVariable("SFD_PREVIEW");
        static int previewN;
        public static void Preview()
        {
            Confirm("Sign out of \"Alt\"?", "Your game and optimizer settings stay. The window goes to the sign-in screen, where you can sign in again or with another account.", "Sign out", "Cancel", false);
            Confirm("Remove \"Alt\" from this app?", "This deletes its sign-in, game settings and optimizer settings from this PC, and can't be undone.\n\nYour game progress is safe on the game's server: you can add the account again and sign in.", "Remove account", "Keep it", true);
            Prompt("Add an account", "Give it a name for its window and tray icon (letters, numbers, spaces, - or _; up to 24). It opens in its own window, where you sign in.", "Add account", 24);
        }

        public static void Info(string heading, string body) { Run(heading, body, new[] { "OK" }, false, null); }
        public static void Error(string heading, string body) { Run(heading, body, new[] { "OK" }, true, null); }
        /// <summary>true when the primary (first) button is chosen.</summary>
        public static bool Confirm(string heading, string body, string yes, string no, bool danger)
        { return Run(heading, body, new[] { yes, no }, danger, null) == 0; }
        public static string Prompt(string heading, string body, string ok, int maxLength)
        {
            var t = new TextBox { MaxLength = maxLength };
            return Run(heading, body, new[] { ok, "Cancel" }, false, t) == 0 ? t.Text : null;
        }
    }

    enum State { Starting, SignIn, Idle, Working, Attention, Offline }

    /// <summary>Status and history lines are info, not commands: shown as non-clickable, but in dark text
    /// (#3c3c3c on the menu's white, 11:1) instead of Windows' faint disabled grey.</summary>
    class ReadableRenderer : ToolStripProfessionalRenderer
    {
        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (!e.Item.Enabled) e.TextColor = Color.FromArgb(60, 60, 60);
            base.OnRenderItemText(e);
        }
    }

    partial class MainForm : Form
    {
        // ---------------------------------------------------------------------------------- paths
        static readonly string ExeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        static readonly string ScriptPath = Path.Combine(ExeDir, "optimizer.user.js");
        static string DataDir { get { return Program.DataDir; } }
        static string SettingsPath { get { return Program.SettingsFor(Program.Profile); } }
        // window title and tray tooltip name the account when there's more than one
        static string AppTitle { get { return Program.Label(Program.Profile) + " · " + Program.AppName; } }
        static string TrayName { get { return "SoulForge " + Program.Label(Program.Profile); } }
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        // Classification of the optimizer's own status texts (English since 3.30; Portuguese kept for older copies)
        static readonly Regex ErrRx = new Regex(@"stopped|failed|error\b|couldn't|could not|parou|n[aã]o consegui|erro\b|falhou", RegexOptions.IgnoreCase);
        static readonly Regex BusyRx = new Regex(@"(…|\.\.\.)\s*(\(\d+(/\d+)?\))?\s*$");

        readonly Settings cfg = new Settings(SettingsPath);
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        readonly ToolStripMenuItem miStatus, miRecent, miNotify, miSound, miStartup, miAccounts;
        readonly Icon[] icons = new Icon[6];
        readonly List<string> recent = new List<string>(); // last 30 events, newest first (bounded)
        readonly System.Windows.Forms.Timer housekeeping = new System.Windows.Forms.Timer();
        readonly System.Windows.Forms.Timer retry = new System.Windows.Forms.Timer();
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

        WebView2 web;
        CoreWebView2Environment env;
        string scriptId, bridgeId, restoreId;
        State state = State.Starting;
        string stateText = "Starting…";
        bool startHidden, quitting, recreating, launchedHidden; // launchedHidden: started in the tray (an update restart, Start with Windows)
        bool wasWorking;
        string lastLog = "", lastError = "", lastNoteShown = "";
        DateTime lastBalloon = DateTime.MinValue, pageLoadedAt = DateTime.UtcNow, startedAt = DateTime.UtcNow;
        int retryDelay = 30;

        public MainForm(bool startHidden, string tabFrom, bool isNew)
        {
            this.startHidden = startHidden; launchedHidden = startHidden;
            if (Program.StartMin) WindowState = FormWindowState.Minimized; // an update restart or Start with Windows: on the taskbar, minimized
            this.tabFrom = tabFrom; this.renameOnShow = isNew;
            Text = AppTitle;
            BackColor = Color.FromArgb(18, 16, 24); // matches the game's dark background: no white flash on load
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(800, 500);
            var wa = Screen.PrimaryScreen.WorkingArea;
            // a new account's window opens a little offset, so it isn't hidden exactly behind another one
            int cascade = Math.Max(0, Program.ListProfiles().IndexOf(Program.Profile)) % 6 * 36;
            var b = new Rectangle(cfg.Int("x", wa.X + wa.Width / 10 + cascade), cfg.Int("y", wa.Y + wa.Height / 10 + cascade),
                                  cfg.Int("w", wa.Width * 8 / 10), cfg.Int("h", wa.Height * 8 / 10));
            if (!SystemInformation.VirtualScreen.IntersectsWith(b)) b = new Rectangle(wa.X + 40, wa.Y + 40, wa.Width * 8 / 10, wa.Height * 8 / 10);
            Bounds = b;
            if (cfg.Bool("max", false)) WindowState = FormWindowState.Maximized;
            // opened from another tab: take its exact place and size
            if (tabFrom != null) { Rectangle tb; bool tmax; string src; if (ReadTabPos(out src, out tb, out tmax)) { WindowState = FormWindowState.Normal; Bounds = tb; if (tmax) WindowState = FormWindowState.Maximized; } }
            InitCaption();

            BuildIcons();
            try { Icon = AppIcon(new Size(256, 256)); } catch { Icon = icons[(int)State.Idle]; } // Windows picks each size it needs from it

            // ---- tray menu
            miStatus = new ToolStripMenuItem("Starting…") { Enabled = false };
            miRecent = new ToolStripMenuItem("Recent activity");
            miNotify = new ToolStripMenuItem("Notifications", null, delegate { Toggle(miNotify, "notify"); }) { Checked = cfg.Bool("notify", true) };
            miSound = new ToolStripMenuItem("Game sound", null, delegate { Toggle(miSound, "sound"); ApplySound(); }) { Checked = cfg.Bool("sound", true) };
            miStartup = new ToolStripMenuItem("Start with Windows", null, delegate { SetStartup(!miStartup.Checked); }) { Checked = IsStartupOn() };
            var miShow = new ToolStripMenuItem("Show SoulForge", null, delegate { ShowWindow(); });
            miShow.Font = new Font(miShow.Font, FontStyle.Bold);
            miAccounts = new ToolStripMenuItem("Accounts");
            var updItems = UpdateMenuItems();
            menu.Items.AddRange(new ToolStripItem[] {
                miStatus, miRecent, new ToolStripSeparator(),
                miShow,
                new ToolStripMenuItem("Reload game + script", null, delegate { ReloadAll(); }),
                new ToolStripMenuItem("Open script folder", null, delegate { OpenScriptFolder(); }),
                new ToolStripSeparator(), miAccounts,
                new ToolStripMenuItem("Sign out of this account…", null, delegate { SignOut(); }),
                new ToolStripSeparator(), miNotify, miSound, miStartup,
                new ToolStripSeparator(), updItems[0], updItems[1],
                new ToolStripSeparator(),
                new ToolStripMenuItem("Quit", null, delegate { Quit(); })
            });
            menu.Opening += delegate { RebuildRecentMenu(); RebuildAccountsMenu(); };
            menu.Font = new Font("Segoe UI", 10f);
            menu.Renderer = new ReadableRenderer();
            tray.ContextMenuStrip = menu;
            tray.Icon = icons[(int)State.Starting];
            tray.Text = TrayName + " · starting";
            tray.Visible = true;
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) ToggleWindow(); };
            tray.BalloonTipClicked += delegate { ShowWindow(); };

            // ---- second instance asks us to show (blocking wait on a background thread: 0 CPU)
            var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ShowEventFor(Program.Profile));
            var t = new Thread(() => { while (true) { showEvent.WaitOne(); try { BeginInvoke((Action)ShowWindow); } catch { return; } } });
            t.IsBackground = true; t.Start();
            var quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.QuitEventFor(Program.Profile));
            var tq = new Thread(() => { quitEvent.WaitOne(); try { BeginInvoke((Action)Quit); } catch { } });
            tq.IsBackground = true; tq.Start();
            // tabs: "come to the front in this spot" / "another tab took this spot: hide"
            var tabEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.TabEventFor(Program.Profile));
            var tt = new Thread(() => { while (true) { tabEvent.WaitOne(); try { BeginInvoke((Action)TakeTabPlace); } catch { return; } } });
            tt.IsBackground = true; tt.Start();
            var awayEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.TabAwayEventFor(Program.Profile));
            var ta = new Thread(() => { while (true) { awayEvent.WaitOne(); try { BeginInvoke((Action)HideForTab); } catch { return; } } });
            ta.IsBackground = true; ta.Start();
            // tell the other windows this account is up now (their tab strips refresh on tabs-*.txt changes; a hidden
            // account can take longer to get here than their 1.5 s re-check, so its tab stayed missing until a click)
            try { File.WriteAllText(Path.Combine(Program.RootDataDir, "tabs-live.txt"), Program.Profile + " " + DateTime.UtcNow.Ticks); } catch { }

            // ---- timers: retry when offline, and a 10-min housekeeping tick (cheap)
            retry.Tick += delegate { retry.Stop(); if (web != null && web.CoreWebView2 != null) web.CoreWebView2.Navigate(Program.GameUrl); };
            housekeeping.Interval = 10 * 60 * 1000;
            housekeeping.Tick += delegate { Housekeeping(); };
            InitUpdater();
            housekeeping.Start();

            CreateWebView();
        }

        protected override void SetVisibleCore(bool value)
        {
            // start straight in the tray when launched with --tray (Start with Windows)
            if (startHidden) { if (!IsHandleCreated) CreateHandle(); value = false; } // the handle can exist early (bounds set): stay hidden anyway
            base.SetVisibleCore(value);
        }

        // ---------------------------------------------------------------------------------- WebView2
        async void CreateWebView()
        {
            try
            {
                if (env == null)
                {
                    // Chromium normally limits hidden pages to ~1 timer wake-up per MINUTE after 5 minutes
                    // ("intensive wake-up throttling"). The optimizer paces its clicks with short timers, so a
                    // forge round would crawl while the app sits in the tray. Turn off only that; the normal
                    // background behavior (no drawing while hidden, lower priority) stays on.
                    var opts = new CoreWebView2EnvironmentOptions();
                    // a hidden account must keep playing at full speed: no timer throttling, no background renderer priority,
                // no Windows efficiency mode (measured hidden before: a 10 ms timer took 12-16 s, so Advisor passes never ended)
                opts.AdditionalBrowserArguments = "--disable-features=IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
                    // troubleshooting only: SFD_DEBUGPORT=9333 exposes DevTools on localhost
                    string dbg = Environment.GetEnvironmentVariable("SFD_DEBUGPORT");
                    int port;
                    if (int.TryParse(dbg, out port) && port > 1024) opts.AdditionalBrowserArguments += " --remote-debugging-port=" + (port + Math.Max(0, Program.ListProfiles().IndexOf(Program.Profile))); // one port per account: main 9333, the next 9334…
                    env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"), opts);
                }
                web = new WebView2();
                web.Dock = DockStyle.Fill;
                web.DefaultBackgroundColor = BackColor;
                Controls.Add(web);
                // force the control's window to exist even while the app starts hidden in the tray;
                // otherwise WebView2 waits for the first time the window is shown
                IntPtr forceHandle = web.Handle;
                await web.EnsureCoreWebView2Async(env);
                var c = web.CoreWebView2;
                c.Settings.IsStatusBarEnabled = false;
                c.Settings.IsPasswordAutosaveEnabled = false; // the game's login is yours: nothing is stored by this app
                c.WebMessageReceived += OnMessage;
                c.NavigationCompleted += OnNavigationCompleted;
                c.ProcessFailed += OnProcessFailed;
                c.NewWindowRequested += OnNewWindow;
                await InstallScripts();
                ApplySound();
                ApplyMemoryTarget();
                c.Navigate(Program.GameUrl);
                recreating = false;
            }
            catch (WebView2RuntimeNotFoundException)
            {
                SetState(State.Attention, "Microsoft Edge WebView2 Runtime is missing");
                if (Dialog.Confirm("Microsoft Edge WebView2 Runtime is missing", "SoulForge Desktop draws the game with it. It's part of Windows 11 and a free download from Microsoft for Windows 10.", "Open the download page", "Not now", false))
                    Process.Start("https://developer.microsoft.com/microsoft-edge/webview2/");
            }
            catch (Exception ex)
            {
                SetState(State.Attention, "Couldn't start the browser engine: " + ex.Message);
            }
        }

        /// <summary>Registers the optimizer + bridge to run in every page load (game updates reload the page).</summary>
        async System.Threading.Tasks.Task InstallScripts()
        {
            var c = web.CoreWebView2;
            if (restoreId == null)
            {
                // runs before the game's own code on every page load: puts back only keys that went missing
                // (after a crash or forced shutdown); never overwrites what's there
                string backup = LoadSettingsBackup();
                if (backup != null && backup.StartsWith("{"))
                    restoreId = await c.AddScriptToExecuteOnDocumentCreatedAsync(
                        "(function(){if(window.top!==window||location.hostname!=='jogar.soulforgeidle.com')return;try{var b=" + backup +
                        ";for(var k in b){if(Object.prototype.hasOwnProperty.call(b,k)&&localStorage.getItem(k)===null&&typeof b[k]==='string')localStorage.setItem(k,b[k]);}}catch(e){}})();");
            }
            if (scriptId != null) { c.RemoveScriptToExecuteOnDocumentCreated(scriptId); scriptId = null; }
            if (bridgeId != null) { c.RemoveScriptToExecuteOnDocumentCreated(bridgeId); bridgeId = null; }
            string user = null;
            try { user = File.ReadAllText(ScriptPath, Encoding.UTF8); } catch { }
            if (user == null)
            {
                AddRecent("optimizer.user.js not found next to the app: the game runs without the optimizer");
                SetState(State.Attention, "optimizer.user.js missing (game runs without it)");
            }
            else
            {
                // Top frame of the game only: the optimizer makes its own hidden iframe with a copy of the game,
                // which must NOT get the optimizer again. Runs at DOMContentLoaded, like Tampermonkey's document-idle.
                string wrapped =
                    "(function(){if(window.top!==window||location.hostname!=='jogar.soulforgeidle.com')return;" +
                    "window.__sfdMachine='" + Program.MachineId() + "';" +
                    "var run=function(){try{\n" + user + "\n}catch(e){try{window.chrome.webview.postMessage(JSON.stringify({fatal:String(e)}))}catch(_){}}};" +
                    "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run,{once:true});else run();})();";
                scriptId = await c.AddScriptToExecuteOnDocumentCreatedAsync(wrapped);
            }
            string bridge;
            using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("bridge.js"))
            using (var r = new StreamReader(s, Encoding.UTF8)) bridge = r.ReadToEnd();
            bridgeId = await c.AddScriptToExecuteOnDocumentCreatedAsync(bridge);
        }

        void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            hiddenSent = -1; ApplyMemoryTarget(); // tell the new page whether this account is hidden
            if (e.IsSuccess)
            {
                // the backup refill is for the first load after a crash only. Later loads (the game's own sign-out
                // reloads the page) must not bring back what you just removed.
                if (restoreId != null && restoreId.Length > 0)
                {
                    try { web.CoreWebView2.RemoveScriptToExecuteOnDocumentCreated(restoreId); } catch { }
                    restoreId = ""; // "" = done for this run
                }
                retryDelay = 30;
                pageLoadedAt = DateTime.UtcNow;
                if (state == State.Offline || state == State.Starting) SetState(State.Starting, "Loading the game…");
                return;
            }
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return; // superseded by another navigation
            // offline / server down: retry with backoff 30 s → 1 → 2 → 5 min
            SetState(State.Offline, "Can't reach the game (" + e.WebErrorStatus + "). Retrying in " + Pretty(retryDelay));
            AddRecent("Connection problem: " + e.WebErrorStatus);
            retry.Interval = retryDelay * 1000;
            retry.Start();
            retryDelay = Math.Min(300, retryDelay * 2);
        }

        void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            AddRecent("Browser engine problem (" + e.ProcessFailedKind + "): recovering");
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                if (recreating) return;
                recreating = true;
                // the whole engine went away: build a fresh WebView2 after a short pause
                BeginInvoke((Action)delegate
                {
                    try { Controls.Remove(web); web.Dispose(); } catch { }
                    web = null; scriptId = bridgeId = restoreId = null; env = null;
                    var t = new System.Windows.Forms.Timer { Interval = 3000 };
                    t.Tick += delegate { t.Stop(); t.Dispose(); CreateWebView(); };
                    t.Start();
                });
            }
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited ||
                     e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
            {
                try { web.CoreWebView2.Reload(); } catch { }
            }
        }

        void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            // Wiki / Discord / Twitch links: open in the normal browser instead of a bare popup window
            e.Handled = true;
            Uri u;
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out u) && (u.Scheme == "https" || u.Scheme == "http"))
                try { Process.Start(u.AbsoluteUri); } catch { }
        }

        // ---------------------------------------------------------------------------------- optimizer state
        void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            Dictionary<string, object> m;
            try { m = json.Deserialize<Dictionary<string, object>>(e.TryGetWebMessageAsString()); } catch { return; }
            object ls;
            if (m.TryGetValue("ls", out ls)) { SaveSettingsBackup(json.Serialize(ls)); return; }
            object acct;
            if (m.TryGetValue("account", out acct)) { CheckAccount(Convert.ToString(acct)); return; }
            object swap;
            if (m.TryGetValue("swapPut", out swap)) { SwapPut(json.Serialize(swap)); return; }
            if (m.ContainsKey("swapGet")) { SwapGet(); return; }
            object fatal;
            if (m.TryGetValue("fatal", out fatal))
            {
                lastError = "Optimizer error: " + fatal;
                AddRecent("Optimizer crashed: " + fatal);
                SetState(State.Attention, "Optimizer error: " + fatal);
                Notify("Optimizer stopped with an error", Convert.ToString(fatal), true);
                return;
            }
            bool loaded = Get<bool>(m, "loaded"), game = Get<bool>(m, "game");
            string button = Get<string>(m, "button") ?? "", status = Get<string>(m, "status") ?? "",
                   note = Get<string>(m, "note") ?? "", log = Get<string>(m, "log") ?? "";
            string extra = button.Contains(" · ") ? button.Substring(button.IndexOf(" · ") + 3).Trim() : "";

            // new forge-log line (the optimizer's own summary of a round) → recent list
            if (log.Length > 0 && log != lastLog)
            {
                bool firstSeen = lastLog.Length == 0;
                lastLog = log;
                if (!firstSeen) AddRecent(StripTime(log));
            }
            if (note.Length > 0 && note != lastNoteShown) { lastNoteShown = note; AddRecent(note.TrimStart('⚔', ' ')); }

            if (dupOf.Length > 0) return; // "open in another client" stays up until that's resolved
            if (!game)
            {
                if (state == State.Attention && lastError.Length > 0) return; // don't hide an error behind "sign in"
                SetState(loaded ? State.SignIn : State.Starting, loaded ? "Sign in to SoulForge in the app window" : "Loading the game…");
                return;
            }
            bool busy = extra.Length > 0 && BusyRx.IsMatch(extra);
            if (busy)
            {
                wasWorking = true;
                SetState(State.Working, Cap(extra, 90));
                return;
            }
            // not busy: did the round end in an error?
            string err = ErrRx.IsMatch(extra) ? extra : (wasWorking && ErrRx.IsMatch(status) ? status : "");
            if (err.Length > 0)
            {
                wasWorking = false;
                SetState(State.Attention, Cap(err, 120));
                if (err != lastError) { lastError = err; AddRecent("Needs attention: " + err); Notify("Optimizer needs attention", err, true); }
                return;
            }
            if (wasWorking)
            {
                wasWorking = false;
                string summary = note.Length > 0 ? note.TrimStart('⚔', ' ') : (status.Length > 0 ? status : "Round finished");
                Notify("Optimizer round finished", summary, false);
            }
            if (state == State.Attention && lastError.Length > 0) return; // keep errors visible until you look
            SetState(State.Idle, "Optimizer on" + (lastLog.Length > 0 ? " · last: " + StripTime(lastLog) : ""));
        }

        // ---------------------------------------------------------------------------------- item swap board
        // "Swap items between my accounts" (optimizer, off by default): each account on this PC leaves a small note in
        // a shared folder (its spare items, and which of the other accounts' spare items it wants). The page asks for
        // the other accounts' notes; the items themselves travel by the game's own mail. Only accounts on this PC,
        // only while the switch is on (switched off, the page sends an empty note).
        static string SwapDir { get { return Path.Combine(Program.RootDataDir, "swap"); } }
        string lastSwap = "";

        void SwapPut(string text)
        {
            if (myAccount.Length == 0 || text == lastSwap || text.Length > 1000000) return;
            lastSwap = text;
            try
            {
                Directory.CreateDirectory(SwapDir);
                string path = Path.Combine(SwapDir, myAccount + ".json"), tmp = path + ".tmp";
                File.WriteAllText(tmp, text, new UTF8Encoding(false));
                if (File.Exists(path)) File.Replace(tmp, path, null); else File.Move(tmp, path);
            }
            catch { }
        }

        void SwapGet()
        {
            var parts = new List<string>();
            try
            {
                if (Directory.Exists(SwapDir))
                    foreach (var f in Directory.GetFiles(SwapDir, "*.json"))
                    {
                        var fi = new FileInfo(f);
                        if (Path.GetFileNameWithoutExtension(f) == myAccount || fi.Length > 1000000 || DateTime.UtcNow - fi.LastWriteTimeUtc > TimeSpan.FromDays(2)) continue;
                        string t = File.ReadAllText(f, Encoding.UTF8);
                        try { json.DeserializeObject(t); } catch { continue; } // only well-formed notes reach the page
                        parts.Add(t);
                    }
            }
            catch { }
            try { if (web != null && web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson("{\"swapBoards\":[" + string.Join(",", parts) + "]}"); } catch { }
        }

        // ---------------------------------------------------------------------------------- settings backup
        // Copy of the game's local storage (sign-in, game settings, optimizer settings), encrypted with Windows
        // DPAPI for the current user only. Written only when it changes; restored only into keys that are missing.
        static string BackupPath { get { return Path.Combine(DataDir, "game-settings.bin"); } }
        static readonly byte[] BackupEntropy = Encoding.UTF8.GetBytes("SoulForgeDesktop.settings.v1");
        string lastBackup;

        void SaveSettingsBackup(string jsonText)
        {
            if (jsonText == lastBackup) return;
            lastBackup = jsonText;
            try
            {
                Directory.CreateDirectory(DataDir);
                byte[] enc = System.Security.Cryptography.ProtectedData.Protect(Encoding.UTF8.GetBytes(jsonText), BackupEntropy,
                    System.Security.Cryptography.DataProtectionScope.CurrentUser);
                string tmp = BackupPath + ".tmp";
                File.WriteAllBytes(tmp, enc);           // write aside, then swap: never a half-written backup
                if (File.Exists(BackupPath)) File.Replace(tmp, BackupPath, null); else File.Move(tmp, BackupPath);
            }
            catch { }
        }

        static string LoadSettingsBackup()
        {
            try
            {
                byte[] dec = System.Security.Cryptography.ProtectedData.Unprotect(File.ReadAllBytes(BackupPath), BackupEntropy,
                    System.Security.Cryptography.DataProtectionScope.CurrentUser);
                return Encoding.UTF8.GetString(dec);
            }
            catch { return null; }
        }

        // ---------------------------------------------------------------------------------- one account, one client
        // The page reports a fingerprint of the signed-in save (a hash, no names). Each client writes a small lease
        // file for its account; if a different client that's still running already holds it, this one pauses its
        // optimizer, so two optimizers never fight over the same account.
        string myAccount = "", dupOf = "";

        void CheckAccount(string id)
        {
            if (!Regex.IsMatch(id, "^[0-9a-f]{8,64}$")) id = "";
            if (id != myAccount) ReleaseLease();
            myAccount = id;
            if (id.Length == 0) { SetDup(""); return; }
            string path = Path.Combine(Program.AccountsDir, id + ".txt");
            try
            {
                if (File.Exists(path))
                {
                    var l = File.ReadAllLines(path);
                    string other = l.Length > 0 ? l[0] : ""; int pid;
                    if (other != Program.Profile && l.Length > 1 && int.TryParse(l[1], out pid) && pid != Process.GetCurrentProcess().Id && Alive(pid))
                    { SetDup(other.Length == 0 ? "Main" : other); return; }
                }
                Directory.CreateDirectory(Program.AccountsDir);
                File.WriteAllText(path, Program.Profile + "\r\n" + Process.GetCurrentProcess().Id);
            }
            catch { }
            SetDup("");
        }

        static bool Alive(int pid)
        {
            try { using (var p = Process.GetProcessById(pid)) return !p.HasExited && p.ProcessName.Equals("SoulForgeDesktop", StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }

        void SetDup(string other)
        {
            if (other == dupOf) return;
            dupOf = other;
            try { if (web != null && web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "sfdPause", other.Length > 0 ? "this account is open in the \"" + other + "\" client" : "" } })); } catch { }
            if (other.Length > 0)
            {
                string msg = "This account is already open in the \"" + other + "\" client: the optimizer is paused here";
                SetState(State.Attention, msg);
                AddRecent(msg);
                Notify("Same account in two clients", msg + ". Sign out here, or close the other one.", true);
            }
            else if (state == State.Attention) SetState(State.Idle, "Optimizer on");
        }

        void ReleaseLease()
        {
            if (myAccount.Length == 0) return;
            try
            {
                string path = Path.Combine(Program.AccountsDir, myAccount + ".txt");
                var l = File.ReadAllLines(path);
                if (l.Length > 1 && l[1] == Process.GetCurrentProcess().Id.ToString()) File.Delete(path);
            }
            catch { }
        }

        // ---------------------------------------------------------------------------------- accounts menu
        void RebuildAccountsMenu()
        {
            miAccounts.DropDownItems.Clear();
            var removable = new List<string>();
            foreach (var p in Program.ListProfiles())
            {
                bool me = p == Program.Profile, running = me || Program.IsRunning(p);
                string label = (p.Length == 0 ? "Main" : p) + (me ? "  (this window)" : running ? "  (open)" : "");
                string prof = p;
                var mi = new ToolStripMenuItem(label, null, delegate { if (prof == Program.Profile) ShowWindow(); else Program.Launch(prof, false); });
                mi.Checked = me;
                miAccounts.DropDownItems.Add(mi);
                if (p.Length > 0 && !running) removable.Add(p);
            }
            miAccounts.DropDownItems.Add(new ToolStripSeparator());
            miAccounts.DropDownItems.Add(new ToolStripMenuItem("Add an account…", null, delegate { AddAccount(); }));
            var miRemove = new ToolStripMenuItem("Remove an account");
            foreach (var p in removable) { string prof = p; miRemove.DropDownItems.Add(new ToolStripMenuItem(p + "…", null, delegate { RemoveAccount(prof); })); }
            if (removable.Count == 0) { miRemove.Enabled = false; miRemove.ToolTipText = "Close an account's window (Quit) to remove it. Main can't be removed."; }
            miAccounts.DropDownItems.Add(miRemove);
        }

        void AddAccount()
        {
            string name = Dialog.Prompt("Add an account",
                "Give it a name for its window and tray icon (letters, numbers, spaces, - or _; up to 24). It opens in its own window, where you sign in.", "Add account", 24);
            if (name == null) return;
            name = name.Trim();
            if (!Program.ValidName(name)) { Dialog.Error("That name can't be used", "Use letters, numbers, spaces, - or _ (up to 24), and not \"Main\"."); return; }
            foreach (var p in Program.ListProfiles()) if (p.Equals(name, StringComparison.OrdinalIgnoreCase)) { Program.Launch(p, false); return; }
            try { Directory.CreateDirectory(Program.DataDirFor(name)); } catch (Exception ex) { Dialog.Error("Couldn't create the account", ex.Message); return; }
            Program.Launch(name, false);
        }

        void RemoveAccount(string p)
        {
            if (Program.IsRunning(p)) { Dialog.Info("\"" + p + "\" is still open", "Quit it from its tray icon first, then remove it."); return; }
            if (!Dialog.Confirm("Remove \"" + p + "\" from this app?",
                "This deletes its sign-in, game settings and optimizer settings from this PC, and can't be undone.\n\n" +
                "Your game progress is safe on the game's server: you can add the account again and sign in.", "Remove account", "Keep it", true)) return;
            try
            {
                Directory.Delete(Program.DataDirFor(p), true);
                try { File.Delete(Program.SettingsFor(p)); } catch { }
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey)) k.DeleteValue(Program.RunValueFor(p), false);
                AddRecent("Removed the account \"" + p + "\"");
            }
            catch (Exception ex) { Dialog.Error("Couldn't remove everything", ex.Message + "\n\nTry again in a few seconds."); }
        }

        /// <summary>Signs this window out of the game: removes the game's sign-in key (optimizer and game settings stay),
        /// clears any cookies (Google/Discord sign-in), updates the backup, and reloads to the sign-in screen.</summary>
        async void SignOut()
        {
            if (web == null || web.CoreWebView2 == null) return;
            if (!Dialog.Confirm("Sign out of " + (Program.Profile.Length == 0 ? "this account" : "\"" + Program.Profile + "\"") + "?",
                "Your game and optimizer settings stay. The window goes to the sign-in screen, where you can sign in again or with another account.", "Sign out", "Cancel", false)) return;
            try
            {
                var c = web.CoreWebView2;
                await c.ExecuteScriptAsync("try{for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);if(/token|auth|session/i.test(k))localStorage.removeItem(k);}}catch(e){}");
                c.CookieManager.DeleteAllCookies();
                // the backup must not bring the sign-in back: drop it now; the page writes a fresh one after reload
                try { File.Delete(BackupPath); } catch { }
                lastBackup = null;
                if (restoreId != null && restoreId.Length > 0) { try { c.RemoveScriptToExecuteOnDocumentCreated(restoreId); } catch { } }
                restoreId = "";
                CheckAccount("");
                lastError = ""; wasWorking = false;
                SetState(State.Starting, "Loading the game…");
                c.Navigate(Program.GameUrl);
                AddRecent("Signed out");
            }
            catch (Exception ex) { Dialog.Error("Couldn't sign out", ex.Message); }
        }

        // ---------------------------------------------------------------------------------- title bar
        // The title bar is a tab strip (see TitleBar.cs). The window keeps its native frame, so resizing, Snap,
        // Aero Shake and the border color still come from Windows.
        protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); Dialog.ThemeTitleBar(Handle); CaptionHandleCreated(); }

        static T Get<T>(Dictionary<string, object> m, string k)
        {
            object o;
            if (m.TryGetValue(k, out o) && o is T) return (T)o;
            return default(T);
        }

        void SetState(State s, string text)
        {
            if (s == state && text == stateText) return;
            state = s; stateText = text;
            tray.Icon = icons[(int)s];
            string label = s == State.Idle ? "Running" : s == State.Working ? "Working" : s == State.Attention ? "Needs attention"
                         : s == State.SignIn ? "Sign in needed" : s == State.Offline ? "Offline" : "Starting";
            tray.Text = Cap(TrayName + " · " + label + (s == State.Idle || s == State.Starting ? "" : ": " + text), 63);
            miStatus.Text = label + " — " + Cap(text, 70);
            Text = AppTitle + " — " + label;
            stateLabel = label;
            if (IsHandleCreated) { LayoutCaption(); Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }
        }
        void ApplyTitles()
        {
            string label = stateLabel;
            tray.Text = Cap(TrayName + " · " + label + (state == State.Idle || state == State.Starting ? "" : ": " + stateText), 63);
            Text = AppTitle + " — " + label;
        }

        // ---------------------------------------------------------------------------------- notifications
        void Notify(string title, string text, bool important)
        {
            if (!miNotify.Checked) return;
            // never in bursts: at most one routine notification every 5 minutes; errors always get through
            if (!important && (DateTime.UtcNow - lastBalloon).TotalMinutes < 5) return;
            if (Visible && WindowState != FormWindowState.Minimized && ContainsFocus) return; // you're looking at it
            lastBalloon = DateTime.UtcNow;
            tray.ShowBalloonTip(8000, title, Cap(text, 240), important ? ToolTipIcon.Warning : ToolTipIcon.Info);
        }

        void AddRecent(string text)
        {
            recent.Insert(0, DateTime.Now.ToString("HH:mm") + "  " + Cap(text.Replace('\n', ' '), 110));
            if (recent.Count > 30) recent.RemoveAt(recent.Count - 1);
        }

        void RebuildRecentMenu()
        {
            miRecent.DropDownItems.Clear();
            if (recent.Count == 0) miRecent.DropDownItems.Add(new ToolStripMenuItem("Nothing yet") { Enabled = false });
            foreach (var r in recent.Count > 12 ? recent.GetRange(0, 12) : recent)
                miRecent.DropDownItems.Add(new ToolStripMenuItem(r) { Enabled = false });
            miRecent.DropDownItems.Add(new ToolStripSeparator());
            miRecent.DropDownItems.Add(new ToolStripMenuItem("Running since " + startedAt.ToLocalTime().ToString("ddd HH:mm")) { Enabled = false });
        }

        // ---------------------------------------------------------------------------------- window / tray
        void ToggleWindow() { if (Visible && WindowState != FormWindowState.Minimized) HideToTray(); else ShowWindow(); }
        // "HideToTray" now minimizes: the window always keeps its taskbar button, so you can see the app is open

        void ShowWindow()
        {
            startHidden = false;
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = cfg.Bool("max", false) ? FormWindowState.Maximized : FormWindowState.Normal;
            Activate();
            ApplyMemoryTarget();
            // you've now seen the error: the panel in the game has the details
            if (state == State.Attention && dupOf.Length == 0) { lastError = ""; SetState(State.Idle, "Optimizer on"); }
        }

        void HideToTray()
        {
            SaveBounds();
            WindowState = FormWindowState.Minimized; // stays on the taskbar (the game keeps running; drawing pauses)
            ApplyMemoryTarget();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; HideToTray(); return; }
            base.OnFormClosing(e);
        }

        void SaveBounds()
        {
            if (WindowState == FormWindowState.Normal) { cfg.Set("x", Left); cfg.Set("y", Top); cfg.Set("w", Width); cfg.Set("h", Height); }
            cfg.Set("max", WindowState == FormWindowState.Maximized);
        }

        /// <summary>
        /// Tells the engine whether anyone can see the page. Hidden: the page gets document.hidden=true, so it
        /// stops drawing frames (requestAnimationFrame pauses) while timers and the game's worker keep running.
        /// Hiding the Form alone does NOT reach the engine, so the control's visibility is set explicitly.
        /// </summary>
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
        int hiddenSent = -1; // what the page was last told (-1: nothing yet; a new page resets it)
        void ApplyMemoryTarget()
        {
            try
            {
                if (web == null) return;
                bool hidden = !Visible || !IsHandleCreated || !IsWindowVisible(Handle) || WindowState == FormWindowState.Minimized;
                // a hidden account stays "visible" to the page: same priority as the tab in front, so the optimizer works
                // just as fast. The optimizer stops drawing the game while it's hidden (like its render switch), so this
                // costs almost nothing.
                if (!web.Visible) web.Visible = true;
                if (web.CoreWebView2 != null && hiddenSent != (hidden ? 1 : 0)) { hiddenSent = hidden ? 1 : 0; var _ = web.CoreWebView2.ExecuteScriptAsync("window.__sfdHiddenNow=" + (hidden ? "true" : "false") + ";window.__sfdHide&&window.__sfdHide(" + (hidden ? "true" : "false") + ")"); }
                if (LowMemWhenHidden && web.CoreWebView2 != null)
                    web.CoreWebView2.MemoryUsageTargetLevel = hidden ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal;
            }
            catch { }
        }
        // Measured hidden on the sign-in screen: working set 552 MB → 198 MB, CPU 1.2% → 1.6% of a core.
        // Set SFD_LOWMEM=0 to turn it off.
        static readonly bool LowMemWhenHidden = Environment.GetEnvironmentVariable("SFD_LOWMEM") != "0";

        void ApplySound()
        {
            try { if (web != null && web.CoreWebView2 != null) web.CoreWebView2.IsMuted = !miSound.Checked; } catch { }
        }

        void Toggle(ToolStripMenuItem mi, string key) { mi.Checked = !mi.Checked; cfg.Set(key, mi.Checked); }

        async void ReloadAll()
        {
            if (web == null || web.CoreWebView2 == null) return;
            await InstallScripts(); // picks up an updated optimizer.user.js
            lastError = ""; wasWorking = false;
            SetState(State.Starting, "Loading the game…");
            web.CoreWebView2.Navigate(Program.GameUrl);
            AddRecent("Reloaded game + script");
        }

        void OpenScriptFolder()
        {
            try { Process.Start("explorer.exe", File.Exists(ScriptPath) ? "/select,\"" + ScriptPath + "\"" : "\"" + ExeDir + "\""); } catch { }
        }

        static bool IsStartupOn()
        {
            using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue(Program.RunValueFor(Program.Profile)) != null;
        }

        void SetStartup(bool on)
        {
            try
            {
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    string args = (Program.Profile.Length == 0 ? "" : " --profile \"" + Program.Profile + "\"") + " --min"; // starts minimized on the taskbar
                    if (on) k.SetValue(Program.RunValueFor(Program.Profile), "\"" + Application.ExecutablePath + "\"" + args);
                    else k.DeleteValue(Program.RunValueFor(Program.Profile), false);
                }
                miStartup.Checked = on;
            }
            catch (Exception ex) { Dialog.Error("Couldn't change the startup setting", ex.Message); }
        }

        /// <summary>Every 10 min. Long-lived pages slowly grow memory; reload only when nobody sees it and nothing runs.</summary>
        async void Housekeeping()
        {
            if (web == null || web.CoreWebView2 == null) return;
            if (dupOf.Length > 0) { string a = myAccount; myAccount = ""; CheckAccount(a); } // other client closed? resume
            bool hidden = !Visible || !IsHandleCreated || !IsWindowVisible(Handle) || WindowState == FormWindowState.Minimized;
            if (hidden && state == State.Idle && (DateTime.UtcNow - pageLoadedAt).TotalHours >= 12 && !await PageBusy())
            {
                AddRecent("Routine refresh after 12 h (keeps memory in check)");
                web.CoreWebView2.Reload();
            }
        }

        void Quit()
        {
            quitting = true;
            ReleaseLease();
            SaveBounds();
            tray.Visible = false;
            if (tabWatch != null) tabWatch.EnableRaisingEvents = false;
            Program.TouchTabs(); // the other windows drop this tab
            Close();
            Application.Exit();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) { tray.Dispose(); menu.Dispose(); housekeeping.Dispose(); retry.Dispose(); if (web != null) web.Dispose(); }
            base.Dispose(disposing);
        }

        // ---------------------------------------------------------------------------------- icons
        /// <summary>Draws the tray icons once at the exact tray size (crisp, no resampling), one per state.</summary>
        void BuildIcons()
        {
            int sz = SystemInformation.SmallIconSize.Width;
            Color[] dot = {
                Color.FromArgb(150, 150, 160),  // Starting
                Color.FromArgb(150, 150, 160),  // SignIn
                Color.FromArgb(80, 200, 110),   // Idle / running
                Color.FromArgb(240, 180, 40),   // Working
                Color.FromArgb(235, 70, 60),    // Attention
                Color.FromArgb(150, 150, 160)   // Offline
            };
            // the tray size's own frame of the embedded .ico (drawn for that exact size, so no resampling blur)
            // the star drawn as vectors at the exact tray size (System.Drawing can't decode the .ico's PNG frames)
            using (var star = new Bitmap(sz, sz))
            {
                using (var g = Graphics.FromImage(star)) { g.Clear(Color.Transparent); DrawStar(g, sz); }
                for (int i = 0; i < icons.Length; i++) icons[i] = Draw(Math.Max(16, sz), star, dot[i], i == (int)State.Offline, i == (int)State.Attention);
            }
        }

        /// <summary>Build check (SFD_PREVIEW): saves the tray icons, as Windows will show them, to PNGs.</summary>
        public static void PreviewTray(string dir)
        {
            Color[] dot = { Color.FromArgb(80, 200, 110), Color.FromArgb(240, 180, 40), Color.FromArgb(235, 70, 60), Color.FromArgb(150, 150, 160) };
            foreach (int sz in new[] { 16, 24, 32 })
                using (var star = new Bitmap(sz, sz))
                {
                    using (var g = Graphics.FromImage(star)) { g.Clear(Color.Transparent); DrawStar(g, sz); }
                    for (int i = 0; i < dot.Length; i++)
                        using (var ic = Draw(sz, star, dot[i], i == 3, i == 2)) using (var b = ic.ToBitmap()) b.Save(Path.Combine(dir, "tray" + sz + "-" + i + ".png"));
                }
        }

        /// <summary>The SoulForge star on a 24-unit grid: the same shape as build.ps1's icon and the optimizer button.</summary>
        static readonly float[] StarPts = { 12, 3.42f, 13.78f, 10.22f, 21.33f, 12, 13.78f, 13.78f, 12, 20.58f, 10.22f, 13.78f, 2.67f, 12, 10.22f, 10.22f };
        static void DrawStar(Graphics g, int sz)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias; g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            float k = sz / 24f * 1.08f, o = (sz - 24 * k) / 2;
            var pts = new PointF[StarPts.Length / 2];
            for (int i = 0; i < pts.Length; i++) pts[i] = new PointF(o + StarPts[i * 2] * k, o + StarPts[i * 2 + 1] * k);
            using (var b = new SolidBrush(Color.FromArgb(243, 182, 76))) g.FillPolygon(b, pts);
            float r = 2.2f * k;
            using (var b = new SolidBrush(Color.FromArgb(255, 132, 67))) g.FillEllipse(b, o + 12 * k - r, o + 12 * k - r, 2 * r, 2 * r);
        }

        /// <summary>The app icon from inside the exe (not via the shell, whose icon cache can keep serving an old one).</summary>
        public static Icon AppIcon(Size size)
        {
            using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.ico")) return new Icon(s, size);
        }

        static Icon Draw(int sz, Image star, Color dot, bool hollow, bool alert)
        {
            using (var bmp = new Bitmap(sz, sz))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(Color.Transparent);
                g.DrawImage(star, 0, 0, sz, sz); // the SoulForge star
                float d = sz * 0.38f, x = sz - d - 0.25f, y = sz - d - 0.25f; // small corner badge: the star stays readable
                using (var outline = new SolidBrush(Color.FromArgb(18, 16, 24))) g.FillEllipse(outline, x - 1.5f, y - 1.5f, d + 3, d + 3);
                if (hollow) using (var p = new Pen(dot, Math.Max(1.5f, sz / 10f))) g.DrawEllipse(p, x + 1, y + 1, d - 2, d - 2);
                else using (var b = new SolidBrush(dot)) g.FillEllipse(b, x, y, d, d);
                if (alert) // Lucide "circle-alert" exclamation mark, so the state doesn't rely on color alone
                    using (var p = new Pen(Color.White, Math.Max(1.4f, d / 6f)) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        float cx = x + d / 2;
                        g.DrawLine(p, cx, y + d * 0.24f, cx, y + d * 0.54f);
                        g.DrawLine(p, cx, y + d * 0.76f, cx + 0.01f, y + d * 0.76f);
                    }
                return Icon.FromHandle(bmp.GetHicon()); // 6 icons for the app's lifetime: no handle churn
            }
        }

        static GraphicsPath RoundRect(RectangleF rc, float r)
        {
            var p = new GraphicsPath();
            p.AddArc(rc.X, rc.Y, r * 2, r * 2, 180, 90);
            p.AddArc(rc.Right - r * 2, rc.Y, r * 2, r * 2, 270, 90);
            p.AddArc(rc.Right - r * 2, rc.Bottom - r * 2, r * 2, r * 2, 0, 90);
            p.AddArc(rc.X, rc.Bottom - r * 2, r * 2, r * 2, 90, 90);
            p.CloseFigure();
            return p;
        }

        // ---------------------------------------------------------------------------------- text helpers
        static string Cap(string s, int n) { return s.Length <= n ? s : s.Substring(0, n - 1) + "…"; }
        static string StripTime(string s) { return Regex.Replace(s, @"^\d{1,2}:\d{2}:\s*", ""); }
        static string Pretty(int sec) { return sec < 60 ? sec + " s" : (sec / 60) + " min"; }
    }
}
