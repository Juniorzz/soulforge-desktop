// Automatic updates from GitHub Releases (C# 5: no interpolation, no ?.).
//
// The release holds manifest.json { "version": "1.1.0", "files": { "<name>": { "sha256": "...", "size": n } } } and the
// files themselves as assets. A file is replaced only when its SHA-256 differs from the local one, is downloaded over
// HTTPS from this repository's own release URLs, and matches the manifest's hash. Never a downgrade: a local file whose version is newer than the release's stays. Only the files listed in Allowed can
// be written, and only next to the exe.
//  - optimizer.user.js: swapped in place; every open account notices the change and reloads (no restart).
//  - the exe or the WebView2 DLLs: the running files are renamed to *.old (Windows allows renaming a running exe),
//    the new ones put in place, then every account quits and the main one starts again with its tabs.
// Checks 10 s after start, then every 2 h; tray: "Check for updates" and "Automatic updates" (on by default).
// The repository comes from update-source.txt next to the exe ("owner/repo"); without it, updates are off.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace SoulForgeDesktop
{
    partial class MainForm
    {
        public const string AppVersion = "1.1.11";
        static readonly string[] Allowed = { "SoulForgeDesktop.exe", "optimizer.user.js", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll" };
        System.Windows.Forms.Timer updTimer;
        ToolStripMenuItem miAutoUpdate;
        FileSystemWatcher scriptWatch;
        string scriptHashLoaded;
        bool updBusy;

        static string UpdateRepo()
        {
            try
            {
                string r = File.ReadAllText(Path.Combine(ExeDir, "update-source.txt")).Trim();
                return System.Text.RegularExpressions.Regex.IsMatch(r, @"^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$") ? r : null;
            }
            catch { return null; }
        }

        static string Sha256File(string path)
        {
            try { using (var s = File.OpenRead(path)) using (var h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(s)).Replace("-", "").ToLowerInvariant(); }
            catch { return ""; }
        }

        ToolStripItem[] UpdateMenuItems()
        {
            miAutoUpdate = new ToolStripMenuItem("Automatic updates", null, delegate { Toggle(miAutoUpdate, "autoUpdate"); }) { Checked = cfg.Bool("autoUpdate", true) };
            return new ToolStripItem[] {
                new ToolStripMenuItem("Check for updates (v" + AppVersion + ")", null, delegate { CheckUpdates(true); }),
                miAutoUpdate
            };
        }

        void InitUpdater()
        {
            // any account reloads when optimizer.user.js changes on disk (an update, or your own edit)
            scriptHashLoaded = Sha256File(Path.Combine(ExeDir, "optimizer.user.js"));
            try
            {
                scriptWatch = new FileSystemWatcher(ExeDir, "optimizer.user.js") { NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size };
                var debounce = new System.Windows.Forms.Timer { Interval = 3000 };
                debounce.Tick += delegate {
                    debounce.Stop();
                    string h = Sha256File(Path.Combine(ExeDir, "optimizer.user.js"));
                    if (h.Length > 0 && h != scriptHashLoaded) { scriptHashLoaded = h; ReloadWhenIdle(); }
                };
                FileSystemEventHandler on = delegate { try { BeginInvoke((Action)delegate { debounce.Stop(); debounce.Start(); }); } catch { } };
                scriptWatch.Changed += on; scriptWatch.Created += on; scriptWatch.Renamed += delegate { try { BeginInvoke((Action)delegate { debounce.Stop(); debounce.Start(); }); } catch { } };
                scriptWatch.EnableRaisingEvents = true;
            }
            catch { }
            // new app files are in place (the flag names their version): every account restarts itself onto them at its
            // own idle moment, so none waits for another or sits closed while another one is busy
            // (an account that restarted for an update never restarts again for that same flag: no loop, whatever it says)
            string flagAtStart = StartedByUpdate ? FlagVersion() : null;
            var flagTimer = new System.Windows.Forms.Timer { Interval = 15000 };
            flagTimer.Tick += async delegate {
                string v = FlagVersion();
                if (v == null || v == AppVersion || v == flagAtStart) return;
                flagTimer.Stop();
                AddRecent("App updated to v" + v + ": restarting this account when the optimizer is idle");
                await WaitIdle(60);
                RestartSelf();
            };
            flagTimer.Start();
            // only the main account checks GitHub (the others pick the files up from disk)
            if (Program.Profile.Length != 0) return;
            updTimer = new System.Windows.Forms.Timer { Interval = 10 * 1000 };
            // every 10 min: 6 calls an hour, far under GitHub's 60 an hour per connection (unsigned API calls), even with several PCs on one network
            updTimer.Tick += delegate { updTimer.Interval = 10 * 60 * 1000; if (cfg.Bool("autoUpdate", true)) CheckUpdates(false); };
            updTimer.Start();
        }

        async void CheckUpdates(bool manual)
        {
            if (updBusy) return;
            string repo = UpdateRepo();
            if (repo == null) { if (manual) Notify("Updates", "No update source set (update-source.txt next to the app).", false); return; }
            updBusy = true;
            try
            {
                string msg = await Task.Run(() => FetchAndApply(repo));
                if (msg == null) { if (manual) Notify("Updates", "You have the latest version (v" + AppVersion + ").", false); return; }
                AddRecent(msg);
                if (msg.StartsWith("restart:"))
                {
                    // never mid-work: each account (this one too, through its flag timer) finishes what it's doing (a fusion,
                    // a trip, a dungeon) and restarts itself onto the new files
                    var mv = System.Text.RegularExpressions.Regex.Match(msg, @"v(\d+(?:\.\d+)+)");
                    Notify("SoulForge Desktop updated", msg.Substring(8) + ". Each account restarts once its optimizer is idle.", false);
                    try { File.WriteAllText(RestartFlag, mv.Success ? mv.Groups[1].Value : "new"); } catch { }
                }
                else Notify("SoulForge Desktop", msg, false);
            }
            catch (Exception ex)
            {
                AddRecent("Update check failed: " + ex.Message);
                if (manual) Notify("Updates", "Couldn't check for updates: " + ex.Message, true);
            }
            finally { updBusy = false; }
        }

        static string RestartFlag { get { return Path.Combine(ExeDir, ".update", "restart"); } }
        bool reloadPending;

        /// <summary>True while the optimizer is mid-work (fusing, forging, a town tripâ€¦) or the party is in a dungeon.</summary>
        internal async Task<bool> PageBusy() { return await PageState() != "idle"; }

        /// <summary>"dungeon" while the party is in a dungeon (a reload ends the run), "work" while the optimizer is
        /// mid-work, else "idle".</summary>
        async Task<string> PageState()
        {
            try
            {
                if (web == null || web.CoreWebView2 == null) return "idle";
                string r = await web.CoreWebView2.ExecuteScriptAsync("(()=>{try{const D=window.__sfoDebug,s=D&&D.liveSave&&D.liveSave();return s&&s.dungeon?'dungeon':window.__sfoWork?'work':'idle'}catch(e){return 'idle'}})()");
                return r == "\"dungeon\"" ? "dungeon" : r == "\"work\"" ? "work" : "idle"; // "null" mid-navigation = idle, as before
            }
            catch { return "idle"; }
        }

        /// <summary>Waits until the page has been idle for two checks in a row (10 s apart): at most maxMin minutes of
        /// optimizer work, but a dungeon run (a Depths climb can last hours) is waited out for up to 12 h.</summary>
        async Task WaitIdle(int maxMin)
        {
            var sw = Stopwatch.StartNew();
            double work = 0;
            int calm = 0;
            while (sw.Elapsed.TotalHours < 12)
            {
                string st = await PageState();
                if (st == "idle") { if (++calm >= 2) return; }
                else { calm = 0; if (st == "work" && (work += 10.0 / 60) >= maxMin) return; }
                await Task.Delay(10000);
            }
        }

        /// <summary>A new optimizer is on disk: reload the game with it once the current work is done.</summary>
        async void ReloadWhenIdle()
        {
            if (reloadPending) return;
            reloadPending = true;
            try
            {
                AddRecent("Optimizer updated: reloading when it's idle");
                await WaitIdle(60);
                ReloadAll();
            }
            finally { reloadPending = false; }
        }

        /// <summary>Returns null (nothing new), "restart:&lt;text&gt;" (binaries replaced) or a text (script only).</summary>
        static string FetchAndApply(string repo)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            var js = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
            string prefix = "https://github.com/" + repo + "/releases/download/";
            Func<WebClient> mk = () => { var w = new WebClient(); w.Headers[HttpRequestHeader.UserAgent] = "SoulForgeDesktop-Updater"; return w; };
            Dictionary<string, object> rel;
            using (var w = mk()) { w.Headers[HttpRequestHeader.Accept] = "application/vnd.github+json"; rel = js.Deserialize<Dictionary<string, object>>(w.DownloadString("https://api.github.com/repos/" + repo + "/releases/latest")); }
            var urls = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var a in (System.Collections.ArrayList)rel["assets"])
            {
                var d = (Dictionary<string, object>)a;
                string u = Convert.ToString(d["browser_download_url"]);
                if (u.StartsWith(prefix, StringComparison.Ordinal)) urls[Convert.ToString(d["name"])] = u;
            }
            if (!urls.ContainsKey("manifest.json")) throw new Exception("the latest release has no manifest");
            Dictionary<string, object> man;
            using (var w = mk()) man = js.Deserialize<Dictionary<string, object>>(w.DownloadString(urls["manifest.json"]));
            string version = Convert.ToString(man["version"]);
            var files = (Dictionary<string, object>)man["files"];
            // only ever forward: a local file newer than the release (a test build, a fix not yet released) stays
            Version relApp = Ver(version), relOpt = Ver(OptPart(version));
            Version locOpt = null;
            try { locOpt = Ver(System.Text.RegularExpressions.Regex.Match(File.ReadAllText(Path.Combine(ExeDir, "optimizer.user.js")), @"const VERSION = '([^']+)'").Groups[1].Value); } catch { }
            bool appNewer = relApp != null && Ver(AppVersion) > relApp, optNewer = relOpt != null && locOpt != null && locOpt > relOpt;

            // one updater at a time (other copies of the app in this folder)
            using (var mx = new Mutex(false, "SoulForgeDesktop.Updater"))
            {
                if (!mx.WaitOne(TimeSpan.FromMinutes(2))) throw new Exception("another update is running");
                try
                {
                    string stage = Path.Combine(ExeDir, ".update");
                    Directory.CreateDirectory(stage);
                    var changed = new List<string>();
                    foreach (var kv in files)
                    {
                        string name = kv.Key;
                        if (Array.IndexOf(Allowed, name) < 0) continue; // never anything else
                        if (name == "optimizer.user.js" ? optNewer : appNewer) continue; // never a downgrade
                        string want = Convert.ToString(((Dictionary<string, object>)kv.Value)["sha256"]).ToLowerInvariant();
                        if (Sha256File(Path.Combine(ExeDir, name)) == want) continue;
                        if (!urls.ContainsKey(name)) throw new Exception(name + " is missing from the release");
                        string tmp = Path.Combine(stage, name);
                        using (var w = mk()) w.DownloadFile(urls[name], tmp);
                        if (Sha256File(tmp) != want) { File.Delete(tmp); throw new Exception(name + " failed its checksum: not installed"); }
                        changed.Add(name);
                    }
                    if (changed.Count == 0) return null;
                    bool binaries = false;
                    foreach (string name in changed)
                    {
                        string dst = Path.Combine(ExeDir, name), tmp = Path.Combine(stage, name);
                        if (name == "optimizer.user.js") { File.Copy(tmp, dst, true); File.Delete(tmp); continue; }
                        binaries = true;
                        string old = dst + ".old";
                        try { if (File.Exists(old)) File.Delete(old); } catch { old = dst + "." + DateTime.Now.Ticks + ".old"; }
                        if (File.Exists(dst)) File.Move(dst, old); // a running exe/DLL can be renamed, not overwritten
                        File.Move(tmp, dst);
                    }
                    return binaries ? "restart:Updated to v" + version : "Optimizer updated (v" + version + ")";
                }
                finally { mx.ReleaseMutex(); }
            }
        }

        /// <summary>The first "x.y.z" in a text as a Version (null when there's none).</summary>
        static Version Ver(string s)
        {
            var m = System.Text.RegularExpressions.Regex.Match(s ?? "", @"\d+(?:\.\d+){1,3}");
            Version v;
            return m.Success && Version.TryParse(m.Value, out v) ? v : null;
        }

        /// <summary>The optimizer's part of a manifest version, "1.1.10 (optimizer 3.101.36)" → "3.101.36".</summary>
        static string OptPart(string s)
        {
            var m = System.Text.RegularExpressions.Regex.Match(s ?? "", @"optimizer\s+(\d+(?:\.\d+)+)");
            return m.Success ? m.Groups[1].Value : null;
        }

        /// <summary>New binaries are in place: this account starts again on them.</summary>
        static string FlagVersion() { try { string v = File.ReadAllText(RestartFlag).Trim(); return v.Length > 0 ? v : null; } catch { return null; } }
        void RestartSelf()
        {
            // comes back the way it was: in front, minimized on the taskbar, or hidden behind another tab
            string how = !Visible ? " --tray" : WindowState == FormWindowState.Minimized ? " --min" : "";
            string a = (Program.Profile.Length == 0 ? "" : "--profile \"" + Program.Profile + "\" ") + "--after-update " + Process.GetCurrentProcess().Id + how;
            try { Process.Start(new ProcessStartInfo(Path.Combine(ExeDir, "SoulForgeDesktop.exe"), a) { UseShellExecute = false }); } catch { return; }
            Quit();
        }

        /// <summary>Started by an update: waits (up to 90 s) for this account's old copy to close before opening.</summary>
        public static bool StartedByUpdate;
        public static void WaitForOldCopies(string[] args)
        {
            int i = Array.IndexOf(args, "--after-update");
            if (i < 0) return;
            StartedByUpdate = true;
            int pid;
            if (i + 1 < args.Length && int.TryParse(args[i + 1], out pid))
                try { using (var old = Process.GetProcessById(pid)) old.WaitForExit(90000); } catch { } // only this account's old copy
            Thread.Sleep(1500); // the engine's helper processes finish writing
            foreach (string f in Directory.GetFiles(ExeDir, "*.old")) try { File.Delete(f); } catch { } // the last account to restart frees them
        }
    }
}
