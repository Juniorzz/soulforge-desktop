// SoulForge Desktop: the title bar as a tab strip.
//
// Every open account is its own process and window (own sign-in, tray icon, optimizer), as before. The tab strip
// makes them feel like one window: switching tabs shows the other account's window in exactly the same place and
// size and hides this one (it keeps running hidden, the same as in the tray). "+" opens another account; double-
// click a tab (or right-click → Rename) to rename it in place.
//
// The window keeps its native frame: WM_NCCALCSIZE only removes the caption, so resizing, Snap (hover the
// maximize button), Aero Shake, dragging and double-click to maximize all come from Windows itself.
// Idle cost: nothing runs. Other windows learn about new/closed/renamed tabs from a FileSystemWatcher (no polling).
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace SoulForgeDesktop
{
    partial class MainForm
    {
        // ---------------------------------------------------------------------------------- state
        readonly string startActive = Program.ActiveTab(); // read before this window marks itself active
        readonly string tabFrom;       // the tab that opened this window (null when opened normally)
        bool renameOnShow;             // a brand-new account: start with its name selected for typing
        string stateLabel = "Starting";
        int capH = 36;                 // caption height in pixels (scaled with the monitor's DPI)
        float dpiScale = 1f;
        List<string> tabs = new List<string>();
        readonly List<Rectangle> tabRects = new List<Rectangle>(), tabCloseRects = new List<Rectangle>();
        Rectangle plusRect, minRect, maxRect, closeRect, statusRect;
        string hover = "", pressed = "";
        bool trackingNc;
        Font capFont, capFontBold;
        TextBox renameBox;
        string renaming;               // profile whose tab is being renamed
        FileSystemWatcher tabWatch;
        System.Windows.Forms.Timer tabRefreshLater;

        static readonly Color CapBg = Color.FromArgb(18, 15, 24), TabOn = Color.FromArgb(40, 32, 52), TabHover = Color.FromArgb(30, 25, 40),
            CapText = Color.FromArgb(233, 223, 207), CapMuted = Color.FromArgb(160, 148, 134), CapGold = Color.FromArgb(243, 210, 140),
            CapAccent = Color.FromArgb(224, 160, 64), CloseRed = Color.FromArgb(196, 43, 28);

        // ---------------------------------------------------------------------------------- Win32
        const int WM_NCCALCSIZE = 0x83, WM_NCHITTEST = 0x84, WM_NCMOUSEMOVE = 0xA0, WM_NCLBUTTONDOWN = 0xA1, WM_NCLBUTTONUP = 0xA2,
                  WM_NCLBUTTONDBLCLK = 0xA3, WM_NCMOUSELEAVE = 0x2A2, WM_DPICHANGED = 0x2E0;
        const int HTCLIENT = 1, HTCAPTION = 2, HTMAXBUTTON = 9, HTTOP = 12, HTTOPLEFT = 13, HTTOPRIGHT = 14;
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int left, top, right, bottom; }
        [StructLayout(LayoutKind.Sequential)] struct TRACKMOUSEEVENT { public int cbSize; public uint dwFlags; public IntPtr hwndTrack; public uint dwHoverTime; }
        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
        [StructLayout(LayoutKind.Sequential)] struct WINDOWPLACEMENT { public int length, flags, showCmd, minX, minY, maxX, maxY, normL, normT, normR, normB; }
        [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
        [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
        [DllImport("user32.dll")] static extern int GetSystemMetricsForDpi(int index, uint dpi);
        [DllImport("user32.dll")] static extern bool TrackMouseEvent(ref TRACKMOUSEEVENT e);
        [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);

        /// <summary>Seamless tab switches: no open/close animation (the other account's window appears in place at once),
        /// and the thin window border and caption drawn in the strip's dark colour instead of the light default.</summary>
        void DarkFrame()
        {
            int on = 1, color = CapBg.R | (CapBg.G << 8) | (CapBg.B << 16);
            try { DwmSetWindowAttribute(Handle, 3 /* DWMWA_TRANSITIONS_FORCEDISABLED */, ref on, 4); } catch { }
            try { DwmSetWindowAttribute(Handle, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref on, 4); } catch { }
            try { DwmSetWindowAttribute(Handle, 34 /* DWMWA_BORDER_COLOR (Windows 11) */, ref color, 4); } catch { }
            try { DwmSetWindowAttribute(Handle, 35 /* DWMWA_CAPTION_COLOR (Windows 11) */, ref color, 4); } catch { }
        }

        // ---------------------------------------------------------------------------------- setup
        void InitCaption()
        {
            DoubleBuffered = true;
            SetStyle(ControlStyles.ResizeRedraw | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
            // the handle can already exist here (setting the bounds creates it): then use the monitor's real DPI
            uint dpi = 96;
            if (IsHandleCreated) try { dpi = GetDpiForWindow(Handle); } catch { }
            ScaleCaption((int)dpi);
            try
            {
                Directory.CreateDirectory(Program.RootDataDir);
                tabWatch = new FileSystemWatcher(Program.RootDataDir, "tabs-*.txt") { IncludeSubdirectories = false, NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName };
                FileSystemEventHandler h = delegate { try { BeginInvoke((Action)OnTabsChanged); } catch { } };
                tabWatch.Changed += h; tabWatch.Created += h;
                tabWatch.EnableRaisingEvents = true;
            }
            catch { }
            // a window that closes can't announce itself after it's gone: look again shortly after any change
            tabRefreshLater = new System.Windows.Forms.Timer { Interval = 1500 };
            tabRefreshLater.Tick += delegate { tabRefreshLater.Stop(); RefreshTabs(); };
            Activated += delegate { RefreshTabs(); if (Visible) Program.SetActiveTab(Program.Profile); };
            // started in the tray (an update restart, Start with Windows): the window is never shown, so the tabs
            // of the last session come back from here, hidden
            if (launchedHidden && tabFrom == null) { var once = new System.Windows.Forms.Timer { Interval = 3000 }; once.Tick += delegate { once.Stop(); OnFirstShow(tabFrom); }; once.Start(); }
            Shown += delegate { OnFirstShow(tabFrom); };
            RefreshTabs();
        }

        bool firstShowDone;
        void OnFirstShow(string tabFrom)
        {
            if (firstShowDone) return;
            firstShowDone = true;
            {
                Program.TouchTabs(); // the other windows add this tab
                Program.RememberTab(Program.Profile, true);
                // a fresh start (nothing else open): bring back the other tabs of the last session, running hidden behind this one
                if (tabFrom == null)
                {
                    bool alone = true;
                    foreach (var q in Program.ListProfiles()) if (q != Program.Profile && Program.IsRunning(q)) { alone = false; break; }
                    if (alone)
                    {
                        // the tab you were on comes back in front (in this window's place); the others run hidden behind
                        string act = startActive;
                        var open = Program.OpenTabs();
                        bool other = act != null && act != Program.Profile && open.Contains(act);
                        foreach (var q in open) if (q != Program.Profile && q != act && !Program.IsRunning(q)) Program.Launch(q, true);
                        if (other && !Program.IsRunning(act)) { WriteTabPos(); Program.Launch(act, false, Program.Profile, false, Program.StartMin); } // the tab you were on takes the front (minimized if this start was)
                    }
                }
                if (tabFrom != null) Program.Signal(Program.TabAwayEventFor(tabFrom)); // took its place: it hides
                if (renameOnShow) { renameOnShow = false; BeginInvoke((Action)delegate { BeginRename(Program.Profile); }); }
            }
        }

        void CaptionHandleCreated()
        {
            uint dpi = 96;
            try { dpi = GetDpiForWindow(Handle); } catch { }
            ScaleCaption((int)dpi);
            DarkFrame();
            // re-run WM_NCCALCSIZE now that we handle it: the native caption goes away, the frame stays
            SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0027 /* NOSIZE|NOMOVE|NOZORDER|FRAMECHANGED */ | 0x0010 /* NOACTIVATE */);
        }

        void ScaleCaption(int dpi)
        {
            dpiScale = dpi / 96f;
            capH = (int)Math.Round(36 * dpiScale);
            if (capFont != null) { capFont.Dispose(); capFontBold.Dispose(); }
            capFont = new Font("Segoe UI", 12.5f * dpiScale, FontStyle.Regular, GraphicsUnit.Pixel);
            capFontBold = new Font("Segoe UI Semibold", 12.5f * dpiScale, FontStyle.Regular, GraphicsUnit.Pixel);
            Padding = new Padding(0, capH, 0, 0); // the game sits below the strip
            if (renameBox != null) { renameBox.Font = capFontBold; }
            LayoutCaption();
            Invalidate();
        }
        int S(float v) { return (int)Math.Round(v * dpiScale); }

        // ---------------------------------------------------------------------------------- tabs
        void OnTabsChanged() { RefreshTabs(); tabRefreshLater.Stop(); tabRefreshLater.Start(); }

        void RefreshTabs()
        {
            var l = new List<string>();
            foreach (var p in Program.ListProfiles()) if (p == Program.Profile || Program.IsRunning(p)) l.Add(p);
            tabs = l;
            ApplyTitles(); // picks up a rename made in another window
            LayoutCaption();
            if (IsHandleCreated) Invalidate(new Rectangle(0, 0, ClientSize.Width, capH));
        }

        void LayoutCaption()
        {
            if (capFont == null) return; // not set up yet (the constructor sets the bounds first)
            int w = ClientSize.Width, bw = S(46);
            closeRect = new Rectangle(w - bw, 0, bw, capH);
            maxRect = new Rectangle(w - 2 * bw, 0, bw, capH);
            minRect = new Rectangle(w - 3 * bw, 0, bw, capH);
            int statusW = S(24) + TextRenderer.MeasureText(stateLabel, capFont, Size.Empty, TextFormatFlags.NoPadding).Width;
            statusRect = new Rectangle(minRect.Left - statusW - S(8), 0, statusW, capH);
            tabRects.Clear(); tabCloseRects.Clear();
            int x = S(38), top = S(6), h = capH - top, plusW = S(30);
            int room = statusRect.Left - S(12) - plusW - x;
            bool closable = tabs.Count > 1;
            var widths = new List<int>();
            int total = 0;
            using (var g = CreateGraphics())
                foreach (var p in tabs)
                {
                    int tw = TextRenderer.MeasureText(g, Program.Label(p), capFontBold, Size.Empty, TextFormatFlags.NoPadding).Width;
                    int wi = Math.Max(S(56), Math.Min(S(220), tw + S(28) + (closable ? S(22) : 0))); // fits the name
                    widths.Add(wi); total += wi;
                }
            // too many tabs for the width: share the room evenly (names get an ellipsis)
            if (total > room && tabs.Count > 0) { int each = Math.Max(S(56), room / tabs.Count); for (int i = 0; i < widths.Count; i++) widths[i] = Math.Min(widths[i], each); }
            for (int i = 0; i < tabs.Count; i++)
            {
                var r = new Rectangle(x, top, widths[i], h);
                tabRects.Add(r);
                int cs = S(18);
                tabCloseRects.Add(closable ? new Rectangle(r.Right - cs - S(7), r.Top + (h - cs) / 2, cs, cs) : Rectangle.Empty);
                x += widths[i] + S(2);
            }
            plusRect = new Rectangle(x + S(4), top + (h - S(26)) / 2, S(26), S(26));
            if (renameBox != null && renaming != null) PlaceRenameBox();
        }

        /// <summary>What's under the point: "tab:i", "x:i", "plus", "min", "max", "close", or "" (empty bar).</summary>
        string TargetAt(Point p)
        {
            if (p.Y >= capH || p.Y < 0) return "";
            if (closeRect.Contains(p)) return "close";
            if (maxRect.Contains(p)) return "max";
            if (minRect.Contains(p)) return "min";
            if (plusRect.Contains(p)) return "plus";
            for (int i = 0; i < tabRects.Count; i++)
            {
                if (tabCloseRects[i] != Rectangle.Empty && tabCloseRects[i].Contains(p) && (tabs[i] == Program.Profile || hover == "tab:" + i || hover == "x:" + i)) return "x:" + i;
                if (tabRects[i].Contains(p)) return "tab:" + i;
            }
            return "";
        }
        static int IndexOf(string target) { int i = target.IndexOf(':'); int n; return i > 0 && int.TryParse(target.Substring(i + 1), out n) ? n : -1; }

        // ---------------------------------------------------------------------------------- painting
        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (e.ClipRectangle.Top >= capH) return;
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            using (var b = new SolidBrush(CapBg)) g.FillRectangle(b, 0, 0, ClientSize.Width, capH);
            // app star
            var st = g.Save();
            g.TranslateTransform(S(11), (capH - S(18)) / 2f);
            DrawStar(g, S(18));
            g.Restore(st);
            // tabs
            for (int i = 0; i < tabs.Count; i++)
            {
                var r = tabRects[i];
                bool me = tabs[i] == Program.Profile, hot = hover == "tab:" + i || hover == "x:" + i;
                if (me || hot)
                    using (var path = TopRound(r, S(6)))
                    using (var b = new SolidBrush(me ? TabOn : TabHover)) g.FillPath(b, path);
                if (me) using (var b = new SolidBrush(CapAccent)) g.FillRectangle(b, r.Left + S(6), r.Top, r.Width - S(12), Math.Max(2, S(2)));
                if (renaming == tabs[i]) continue; // the text box draws the name
                bool closable = tabCloseRects[i] != Rectangle.Empty;
                var tr = new Rectangle(r.Left + S(12), r.Top, r.Width - S(24) - (closable ? S(18) : 0), r.Height);
                TextRenderer.DrawText(g, Program.Label(tabs[i]), me ? capFontBold : capFont, tr, me ? CapGold : hot ? CapText : CapMuted,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
                if (closable && (me || hot))
                {
                    var cr = tabCloseRects[i];
                    if (hover == "x:" + i) using (var b = new SolidBrush(Color.FromArgb(70, 255, 255, 255))) g.FillEllipse(b, cr);
                    DrawCross(g, cr, S(4.5f), hover == "x:" + i ? CapText : CapMuted, Math.Max(1.2f, 1.3f * dpiScale));
                }
            }
            // +
            if (hover == "plus") using (var b = new SolidBrush(TabHover)) g.FillEllipse(b, plusRect);
            using (var p = new Pen(hover == "plus" ? CapText : CapMuted, Math.Max(1.4f, 1.5f * dpiScale)))
            {
                float cx = plusRect.Left + plusRect.Width / 2f, cy = plusRect.Top + plusRect.Height / 2f, a = S(6);
                g.DrawLine(p, cx - a, cy, cx + a, cy); g.DrawLine(p, cx, cy - a, cx, cy + a);
            }
            // this account's status (Running / Working / Needs attention…)
            Color dot = state == State.Idle ? Color.FromArgb(80, 200, 110) : state == State.Working ? Color.FromArgb(240, 180, 40)
                      : state == State.Attention ? Color.FromArgb(235, 70, 60) : Color.FromArgb(150, 150, 160);
            Size ts = TextRenderer.MeasureText(g, stateLabel, capFont, Size.Empty, TextFormatFlags.NoPadding);
            int sx = statusRect.Right - ts.Width, d = S(7);
            using (var b = new SolidBrush(dot)) g.FillEllipse(b, sx - d - S(6), (capH - d) / 2f, d, d);
            TextRenderer.DrawText(g, stateLabel, capFont, new Rectangle(sx, 0, ts.Width + S(2), capH), CapMuted,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine | TextFormatFlags.NoPadding);
            // window buttons (drawn like Windows 11's)
            g.SmoothingMode = SmoothingMode.None;
            if (hover == "min" || hover == "max") using (var b = new SolidBrush(Color.FromArgb(pressed == hover ? 46 : 30, 255, 255, 255))) g.FillRectangle(b, hover == "min" ? minRect : maxRect);
            if (hover == "close") using (var b = new SolidBrush(pressed == "close" ? Color.FromArgb(160, 36, 24) : CloseRed)) g.FillRectangle(b, closeRect);
            float lw = Math.Max(1f, dpiScale);
            using (var p = new Pen(CapText, lw))
            {
                int a = S(5);
                int mx = minRect.Left + minRect.Width / 2, my = capH / 2;
                g.DrawLine(p, mx - a, my, mx + a, my);
                int xx = maxRect.Left + maxRect.Width / 2;
                if (WindowState == FormWindowState.Maximized)
                {
                    int s2 = S(8), o = S(2);
                    g.DrawRectangle(p, xx - a, my - a + o, s2, s2);
                    g.DrawLine(p, xx - a + o, my - a, xx + a, my - a); g.DrawLine(p, xx + a, my - a, xx + a, my + a - o);
                }
                else g.DrawRectangle(p, xx - a, my - a, 2 * a, 2 * a);
            }
            g.SmoothingMode = SmoothingMode.AntiAlias;
            DrawCross(g, closeRect, S(5), CapText, lw);
        }

        static void DrawCross(Graphics g, Rectangle r, float a, Color c, float w)
        {
            float cx = r.Left + r.Width / 2f, cy = r.Top + r.Height / 2f;
            using (var p = new Pen(c, w)) { g.DrawLine(p, cx - a, cy - a, cx + a, cy + a); g.DrawLine(p, cx - a, cy + a, cx + a, cy - a); }
        }
        static GraphicsPath TopRound(Rectangle r, int rad)
        {
            var p = new GraphicsPath();
            p.AddArc(r.Left, r.Top, rad * 2, rad * 2, 180, 90);
            p.AddArc(r.Right - rad * 2, r.Top, rad * 2, rad * 2, 270, 90);
            p.AddLine(r.Right, r.Bottom, r.Left, r.Bottom);
            p.CloseFigure();
            return p;
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (IsHandleCreated) ApplyMemoryTarget();
            LayoutCaption();
        }

        // ---------------------------------------------------------------------------------- native frame
        protected override void WndProc(ref Message m)
        {
            switch (m.Msg)
            {
                case WM_NCCALCSIZE:
                    if (m.WParam != IntPtr.Zero)
                    {
                        // keep Windows' frame on the left, right and bottom; drop only the caption
                        var r0 = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
                        int top = r0.top;
                        base.WndProc(ref m);
                        var r = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
                        r.top = top;
                        if (IsZoomed(Handle))
                        {
                            // maximized windows hang over the screen edge by the frame: keep the strip on screen
                            uint dpi = 96; try { dpi = GetDpiForWindow(Handle); } catch { }
                            try { r.top += GetSystemMetricsForDpi(33 /*SM_CYFRAME*/, dpi) + GetSystemMetricsForDpi(92 /*SM_CXPADDEDBORDER*/, dpi); } catch { r.top += 8; }
                        }
                        Marshal.StructureToPtr(r, m.LParam, false);
                        m.Result = IntPtr.Zero;
                        return;
                    }
                    break;
                case WM_NCHITTEST:
                    {
                        base.WndProc(ref m);
                        if ((int)m.Result != HTCLIENT) return;
                        var p = PointToClient(new Point((short)((long)m.LParam & 0xFFFF), (short)(((long)m.LParam >> 16) & 0xFFFF)));
                        if (WindowState == FormWindowState.Normal && p.Y < S(5))
                        { m.Result = (IntPtr)(p.X < S(14) ? HTTOPLEFT : p.X > ClientSize.Width - S(14) ? HTTOPRIGHT : HTTOP); return; }
                        if (p.Y < capH)
                        {
                            string t = TargetAt(p);
                            // the maximize button reports itself, so Windows 11 shows Snap layouts on hover
                            m.Result = (IntPtr)(t == "max" ? HTMAXBUTTON : t == "" ? HTCAPTION : HTCLIENT);
                        }
                        return;
                    }
                case WM_NCMOUSEMOVE:
                    {
                        string h = (int)m.WParam == HTMAXBUTTON ? "max" : "";
                        if (h != hover) { hover = h; Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }
                        if (!trackingNc)
                        {
                            var tme = new TRACKMOUSEEVENT { cbSize = Marshal.SizeOf(typeof(TRACKMOUSEEVENT)), dwFlags = 0x12 /* LEAVE|NONCLIENT */, hwndTrack = Handle };
                            trackingNc = TrackMouseEvent(ref tme);
                        }
                        break;
                    }
                case WM_NCMOUSELEAVE:
                    trackingNc = false;
                    if (hover == "max") { hover = ""; pressed = ""; Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }
                    break;
                case WM_NCLBUTTONDOWN:
                case WM_NCLBUTTONDBLCLK:
                    if ((int)m.WParam == HTMAXBUTTON) { pressed = "max"; Invalidate(maxRect); m.Result = IntPtr.Zero; return; }
                    break;
                case WM_NCLBUTTONUP:
                    if ((int)m.WParam == HTMAXBUTTON)
                    {
                        bool go = pressed == "max";
                        pressed = ""; m.Result = IntPtr.Zero;
                        if (go) ToggleMaximize();
                        return;
                    }
                    break;
                case WM_DPICHANGED:
                    base.WndProc(ref m);
                    ScaleCaption((int)((long)m.WParam & 0xFFFF));
                    return;
            }
            base.WndProc(ref m);
        }

        void ToggleMaximize() { WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }

        // ---------------------------------------------------------------------------------- mouse
        static readonly string TabLog = Environment.GetEnvironmentVariable("SFD_TABLOG");
        static void Dbg(string s) { if (TabLog != null) try { File.AppendAllText(TabLog, DateTime.Now.ToString("HH:mm:ss.fff ") + s + "\r\n"); } catch { } }
        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            Dbg("move " + e.Location + " -> " + TargetAt(e.Location) + " plus=" + plusRect + " capH=" + capH);
            string h = TargetAt(e.Location);
            if (h.StartsWith("x:") || h.StartsWith("tab:")) { } // fine
            if (h != hover) { hover = h; Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }
        }
        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (hover != "" && hover != "max") { hover = ""; pressed = ""; Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); }
        }
        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            pressed = TargetAt(e.Location);
            // double-click on this window's own tab: rename it in place (e.Clicks comes from the message itself)
            int di = IndexOf(pressed);
            if (e.Button == MouseButtons.Left && e.Clicks == 2 && pressed.StartsWith("tab:") && di >= 0 && di < tabs.Count && tabs[di] == Program.Profile) { pressed = ""; BeginRename(tabs[di]); return; }
            if (pressed == "min" || pressed == "close") Invalidate(pressed == "min" ? minRect : closeRect);
        }
        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            string t = TargetAt(e.Location), was = pressed;
            Dbg("up " + e.Location + " t=" + t + " was=" + was + " btn=" + e.Button);
            pressed = "";
            if (t != was || t == "") { Invalidate(new Rectangle(0, 0, ClientSize.Width, capH)); return; }
            int i = IndexOf(t);
            if (e.Button == MouseButtons.Middle && i >= 0 && i < tabs.Count) { CloseTab(tabs[i]); return; } // browser habit
            if (e.Button == MouseButtons.Right && i >= 0 && i < tabs.Count) { ShowTabMenu(tabs[i], e.Location); return; }
            if (e.Button != MouseButtons.Left) return;
            if (t == "min") { WindowState = FormWindowState.Minimized; return; }
            if (t == "close") { HideToTray(); return; }
            if (t == "plus") { PlusClicked(); return; }
            if (t.StartsWith("x:") && i < tabs.Count) { CloseTab(tabs[i]); return; }
            if (t.StartsWith("tab:") && i < tabs.Count && tabs[i] != Program.Profile) SwitchTo(tabs[i], false);
        }

        void ShowTabMenu(string p, Point at)
        {
            var m = new ContextMenuStrip { Font = new Font("Segoe UI", 10f), Renderer = new ReadableRenderer() };
            m.Items.Add(new ToolStripMenuItem("Rename", null, delegate { BeginRename(p); }));
            if (p != Program.Profile) m.Items.Add(new ToolStripMenuItem("Switch to this tab", null, delegate { SwitchTo(p, false); }));
            if (tabs.Count > 1) { m.Items.Add(new ToolStripSeparator()); m.Items.Add(new ToolStripMenuItem("Close tab…", null, delegate { CloseTab(p); })); }
            m.Closed += delegate { BeginInvoke((Action)m.Dispose); };
            m.Show(this, at);
        }

        // ---------------------------------------------------------------------------------- switching
        void WriteTabPos()
        {
            Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            // a maximized window can remember its normal size on another monitor (maximized on the left screen, last
            // restored on the right one): the next tab would open on that other monitor. Keep it on the one you see.
            if (WindowState != FormWindowState.Normal)
            {
                var wa = Screen.FromHandle(Handle).WorkingArea;
                if (!wa.Contains(new Point(b.X + b.Width / 2, b.Y + b.Height / 2)))
                {
                    int w = Math.Min(b.Width, wa.Width), h = Math.Min(b.Height, wa.Height);
                    b = new Rectangle(wa.X + (wa.Width - w) / 2, wa.Y + (wa.Height - h) / 2, w, h);
                }
            }
            try
            {
                File.WriteAllText(Program.TabPosPath, Program.ArgName(Program.Profile) + "\n" + b.X + "," + b.Y + "," + b.Width + "," + b.Height + "," +
                    (WindowState == FormWindowState.Maximized ? 1 : 0));
            }
            catch { }
        }
        static bool ReadTabPos(out string src, out Rectangle b, out bool max)
        {
            src = null; b = Rectangle.Empty; max = false;
            try
            {
                var l = File.ReadAllText(Program.TabPosPath).Split('\n');
                var n = l[1].Split(',');
                src = l[0].Trim(); if (src.Equals("Main", StringComparison.OrdinalIgnoreCase)) src = "";
                b = new Rectangle(int.Parse(n[0]), int.Parse(n[1]), int.Parse(n[2]), int.Parse(n[3]));
                max = n[4].Trim() == "1";
                return SystemInformation.VirtualScreen.IntersectsWith(b) && b.Width > 200 && b.Height > 150;
            }
            catch { return false; }
        }

        /// <summary>Shows account p in this window's place and size; this one keeps running hidden.</summary>
        void SwitchTo(string p, bool isNew)
        {
            if (p == Program.Profile) return;
            WriteTabPos();
            try { AllowSetForegroundWindow(-1); } catch { } // lets the other window come to the front
            if (isNew || !Program.Signal(Program.TabEventFor(p))) Program.Launch(p, false, Program.Profile, isNew);
            // the other window hides this one once it's showing (TabAway); if it never answers, we stay put
        }

        /// <summary>Another tab asked this account to come forward in its place.</summary>
        void TakeTabPlace()
        {
            string src; Rectangle b; bool max;
            bool ok = ReadTabPos(out src, out b, out max);
            startHidden = false;
            // shown cloaked (there and painting, but invisible), uncloaked once painted: Windows never displays an
            // unpainted (white) frame, and the old tab hides only after this one is on screen
            int cloak = 1;
            try { DwmSetWindowAttribute(Handle, 13 /* DWMWA_CLOAK */, ref cloak, 4); } catch { }
            if (ok)
            {
                if (WindowState != FormWindowState.Normal) WindowState = FormWindowState.Normal;
                Bounds = b;
                // a hidden window that was maximized keeps Windows' own normal position (maybe on another monitor),
                // and maximizes there: set that position directly, in workspace coordinates
                try
                {
                    var p = new WINDOWPLACEMENT { length = Marshal.SizeOf(typeof(WINDOWPLACEMENT)) };
                    if (GetWindowPlacement(Handle, ref p))
                    {
                        var ps = Screen.PrimaryScreen; int ox = ps.WorkingArea.X - ps.Bounds.X, oy = ps.WorkingArea.Y - ps.Bounds.Y;
                        p.normL = b.Left - ox; p.normT = b.Top - oy; p.normR = b.Right - ox; p.normB = b.Bottom - oy;
                        p.flags = 0; p.showCmd = 0; // SW_HIDE: stays hidden (and cloaked) until Show() below
                        SetWindowPlacement(Handle, ref p);
                    }
                }
                catch { }
            }
            // maximized windows come up maximized directly (no normal-size frame first)
            if (ok && max) WindowState = FormWindowState.Maximized;
            Show();
            Refresh();
            Activate();
            try { SetForegroundWindow(Handle); } catch { }
            ApplyMemoryTarget();
            RefreshTabs();
            var reveal = new System.Windows.Forms.Timer { Interval = 80 }; // a few frames for the strip and the game to paint
            reveal.Tick += delegate
            {
                reveal.Stop(); reveal.Dispose();
                int off = 0;
                try { DwmSetWindowAttribute(Handle, 13, ref off, 4); } catch { }
                if (src != null && src != Program.Profile) Program.Signal(Program.TabAwayEventFor(src));
            };
            reveal.Start();
        }
        /// <summary>Another tab took this window's place: keep running hidden (no tray balloon, it's a tab switch).</summary>
        void HideForTab()
        {
            if (renaming != null) EndRename(true);
            SaveBounds();
            Hide();
            ApplyMemoryTarget();
        }

        void PlusClicked()
        {
            var closed = new List<string>();
            foreach (var p in Program.ListProfiles()) if (!tabs.Contains(p) && !Program.IsRunning(p)) closed.Add(p);
            if (closed.Count == 0) { NewAccountTab(); return; }
            var m = new ContextMenuStrip { Font = new Font("Segoe UI", 10f), Renderer = new ReadableRenderer() };
            var mi = new ToolStripMenuItem("New account", null, delegate { NewAccountTab(); });
            mi.Font = new Font(mi.Font, FontStyle.Bold);
            m.Items.Add(mi);
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(new ToolStripMenuItem("Open again") { Enabled = false });
            foreach (var p in closed) { string prof = p; m.Items.Add(new ToolStripMenuItem("   " + Program.Label(p), null, delegate { SwitchTo(prof, false); })); }
            m.Closed += delegate { BeginInvoke((Action)m.Dispose); };
            m.Show(this, new Point(plusRect.Left, plusRect.Bottom + S(4)));
        }

        /// <summary>A new account in a new tab, named "Account 2", "Account 3"…; it opens with the name ready to type over.</summary>
        void NewAccountTab()
        {
            var all = Program.ListProfiles();
            string id = null;
            for (int n = 2; n < 1000 && id == null; n++)
            {
                string c = "Account " + n;
                bool taken = false;
                foreach (var p in all) if (p.Equals(c, StringComparison.OrdinalIgnoreCase)) taken = true;
                if (!taken && !Directory.Exists(Program.DataDirFor(c))) id = c;
            }
            if (id == null) return;
            try { Directory.CreateDirectory(Program.DataDirFor(id)); } catch (Exception ex) { Dialog.Error("Couldn't create the account", ex.Message); return; }
            AddRecent("New account tab \"" + id + "\"");
            SwitchTo(id, true);
        }

        void CloseTab(string p)
        {
            if (tabs.Count < 2) return;
            if (!Dialog.Confirm("Close the \"" + Program.Label(p) + "\" tab?",
                "The game and the optimizer stop for this account until you open it again with +. Its sign-in and settings stay.", "Close tab", "Cancel", false)) return;
            Program.RememberTab(p, false); // closed on purpose: not reopened next time
            if (p != Program.Profile) { Program.Signal(Program.QuitEventFor(p)); OnTabsChanged(); return; }
            // closing this window's own tab: the neighbor takes the place first
            int i = tabs.IndexOf(p);
            string next = tabs[i + 1 < tabs.Count ? i + 1 : i - 1];
            WriteTabPos();
            try { AllowSetForegroundWindow(-1); } catch { }
            Program.Signal(Program.TabEventFor(next));
            Quit();
        }

        // ---------------------------------------------------------------------------------- rename in place
        void BeginRename(string p)
        {
            int i = tabs.IndexOf(p);
            if (i < 0) return;
            if (renaming != null) EndRename(true);
            renaming = p;
            Dbg("rename begin " + p);
            renameBox = new TextBox
            {
                BorderStyle = BorderStyle.None, BackColor = TabOn, ForeColor = CapGold, Font = capFontBold, MaxLength = 24,
                Text = Program.Label(p)
            };
            renameBox.KeyDown += (s, e) =>
            {
                if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; EndRename(true); }
                else if (e.KeyCode == Keys.Escape) { e.SuppressKeyPress = true; EndRename(false); }
            };
            renameBox.LostFocus += delegate { if (renaming != null) BeginInvoke((Action)delegate { EndRename(true); }); };
            Controls.Add(renameBox);
            renameBox.BringToFront();
            PlaceRenameBox();
            renameBox.Focus();
            renameBox.SelectAll();
            Invalidate(new Rectangle(0, 0, ClientSize.Width, capH));
        }
        void PlaceRenameBox()
        {
            int i = tabs.IndexOf(renaming);
            if (i < 0 || renameBox == null) return;
            var r = tabRects[i];
            int h = renameBox.PreferredHeight;
            int right = tabCloseRects[i] != Rectangle.Empty ? tabCloseRects[i].Left - S(4) : r.Right - S(10);
            renameBox.Bounds = new Rectangle(r.Left + S(12), r.Top + (r.Height - h) / 2, Math.Max(S(40), right - r.Left - S(12)), h);
        }
        void EndRename(bool save)
        {
            if (renaming == null || renameBox == null) return;
            string p = renaming, text = renameBox.Text;
            Dbg("rename end save=" + save + " text=" + text + " focused=" + ContainsFocus);
            renaming = null;
            var box = renameBox; renameBox = null;
            Controls.Remove(box); box.Dispose();
            if (save) Program.SetLabel(p, text);
            if (save && p == Program.Profile) ApplyTitles();
            LayoutCaption();
            Invalidate(new Rectangle(0, 0, ClientSize.Width, capH));
            if (web != null) web.Focus();
        }
    }
}
