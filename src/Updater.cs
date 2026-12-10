// Automatic updates from GitHub Releases (C# 5: no interpolation, no ?.).
//
// The release holds manifest.json { "version": "1.1.0", "files": { "<name>": { "sha256": "...", "size": n } } } and the
// files themselves as assets. A file is replaced only when its SHA-256 differs from the local one, is downloaded over
// HTTPS from this repository's own release URLs, and matches the manifest's hash. Only the files listed in Allowed can
// be written, and only next to the exe.
//  - optimizer.user.js: swapped in place; every open account notices the change and reloads (no restart).
//  - the exe or the WebView2 DLLs: the running files are renamed to *.old (Windows allows renaming a running exe),
//    the new ones put in place, then every account quits and the main one starts again with its tabs.
// Checks 90 s after start, then every 6 h; tray: "Check for updates" and "Automatic updates" (on by default).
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
        public const string AppVersion = "1.1.1";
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
                    if (h.Length > 0 && h != scriptHashLoaded) { scriptHashLoaded = h; AddRecent("Optimizer updated: reloading"); ReloadAll(); }
                };
                FileSystemEventHandler on = delegate { try { BeginInvoke((Action)delegate { debounce.Stop(); debounce.Start(); }); } catch { } };
                scriptWatch.Changed += on; scriptWatch.Created += on; scriptWatch.Renamed += delegate { try { BeginInvoke((Action)delegate { debounce.Stop(); debounce.Start(); }); } catch { } };
                scriptWatch.EnableRaisingEvents = true;
            }
            catch { }
            // only the main account checks GitHub (the others pick the files up from disk)
            if (Program.Profile.Length != 0) return;
            updTimer = new System.Windows.Forms.Timer { Interval = 90 * 1000 };
            updTimer.Tick += delegate { updTimer.Interval = 6 * 3600 * 1000; if (cfg.Bool("autoUpdate", true)) CheckUpdates(false); };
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
                    Notify("SoulForge Desktop updated", msg.Substring(8) + ". Restarting all accountsâ€¦", false);
                    await Task.Delay(3000);
                    RestartAllForUpdate();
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

        /// <summary>New binaries are in place: every account quits, then the main one starts again (it reopens its tabs).</summary>
        void RestartAllForUpdate()
        {
            try { Process.Start(new ProcessStartInfo(Path.Combine(ExeDir, "SoulForgeDesktop.exe"), "--after-update " + Process.GetCurrentProcess().Id + (Visible ? "" : " --tray")) { UseShellExecute = false }); } catch { return; }
            foreach (var p in Program.ListProfiles())
                if (p != Program.Profile) try { using (var ev = EventWaitHandle.OpenExisting(Program.QuitEventFor(p))) ev.Set(); } catch { }
            Quit();
        }

        /// <summary>Started by an update: waits (up to 90 s) for every old copy to close before opening.</summary>
        public static void WaitForOldCopies(string[] args)
        {
            int i = Array.IndexOf(args, "--after-update");
            if (i < 0) return;
            var sw = Stopwatch.StartNew();
            int me = Process.GetCurrentProcess().Id;
            while (sw.Elapsed.TotalSeconds < 90)
            {
                bool any = false;
                foreach (var p in Process.GetProcessesByName("SoulForgeDesktop")) if (p.Id != me) { any = true; break; }
                if (!any) break;
                Thread.Sleep(500);
            }
            Thread.Sleep(1500); // the engine's helper processes finish writing
            foreach (string f in Directory.GetFiles(ExeDir, "*.old")) try { File.Delete(f); } catch { }
        }
    }
}
