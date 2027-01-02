using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyCompany("PureSync")]
[assembly: AssemblyCopyright("PureSync")]
[assembly: AssemblyVersion("1.1.1.0")]
[assembly: AssemblyFileVersion("1.1.1.0")]

namespace PureSyncLauncher
{
    internal sealed class SubStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _offset;
        private readonly long _length;
        private long _pos;

        public SubStream(Stream inner, long offset, long length)
        {
            _inner = inner;
            _offset = offset;
            _length = length;
            _pos = 0;
            _inner.Position = _offset;
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }

        public override long Position
        {
            get { return _pos; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override void Flush() { }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long remaining = _length - _pos;
            if (remaining <= 0) return 0;
            if (count > remaining) count = (int)remaining;
            if (_inner.Position != _offset + _pos)
            {
                _inner.Position = _offset + _pos;
            }
            int n = _inner.Read(buffer, offset, count);
            _pos += n;
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target = _pos;
            if (origin == SeekOrigin.Begin) target = offset;
            else if (origin == SeekOrigin.Current) target = _pos + offset;
            else if (origin == SeekOrigin.End) target = _length + offset;

            if (target < 0) target = 0;
            if (target > _length) target = _length;
            _pos = target;
            _inner.Position = _offset + _pos;
            return _pos;
        }

        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }

    internal sealed class SplashForm : Form
    {
        private int _pct;
        private Exception _error;
        private readonly Action<Action<int>> _work;
        private readonly float _dpiScale;
        private readonly Font _brandFont;
        private readonly Font _badgeFont;
        private readonly Font _subFont;
        private readonly Font _pctFont;

        public Exception ExtractionError { get { return _error; } }

        public SplashForm(Action<Action<int>> work)
        {
            _work = work;
            _pct = 4;
            float dpi = 96f;
            try
            {
                using (Graphics g = CreateGraphics())
                {
                    if (g.DpiX > 0f) dpi = g.DpiX;
                }
            }
            catch { }
            _dpiScale = dpi / 96f;

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = true;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(9, 10, 14);
            ClientSize = new Size(S(396), S(112));
            Text = "PureSync";
            try { Icon = Icon.ExtractAssociatedIcon(Process.GetCurrentProcess().MainModule.FileName); } catch { }

            _brandFont = CreateBestFont(new string[] { "Bahnschrift", "Segoe UI" }, 14.2f, FontStyle.Bold | FontStyle.Italic);
            _badgeFont = CreateBestFont(new string[] { "Cascadia Mono", "Consolas" }, 7.4f, FontStyle.Bold);
            _subFont = CreateBestFont(new string[] { "Cascadia Mono", "Consolas", "Segoe UI" }, 8.0f, FontStyle.Regular);
            _pctFont = CreateBestFont(new string[] { "Cascadia Mono", "Consolas" }, 8.6f, FontStyle.Bold);
        }

        private int S(float px)
        {
            return (int)Math.Round(px * _dpiScale);
        }

        private static Font CreateBestFont(string[] families, float ptSize, FontStyle style)
        {
            for (int i = 0; i < families.Length; i++)
            {
                try
                {
                    Font f = new Font(families[i], ptSize, style);
                    if (string.Equals(f.Name, families[i], StringComparison.OrdinalIgnoreCase))
                    {
                        return f;
                    }
                    f.Dispose();
                }
                catch { }
            }
            return new Font("Segoe UI", ptSize, style);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Thread worker = new Thread(RunWorker);
            worker.IsBackground = true;
            worker.Start();
        }

        private void RunWorker()
        {
            try
            {
                _work(delegate(int p)
                {
                    if (IsDisposed) return;
                    try
                    {
                        BeginInvoke((MethodInvoker)delegate
                        {
                            if (p > _pct)
                            {
                                _pct = p > 100 ? 100 : p;
                                Invalidate();
                            }
                        });
                    }
                    catch { }
                });
            }
            catch (Exception ex)
            {
                _error = ex;
            }

            try
            {
                if (!IsDisposed)
                {
                    BeginInvoke((MethodInvoker)delegate { Close(); });
                }
            }
            catch { }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            RenderSplashSurface(e.Graphics, Width, Height, _dpiScale, _pct, _brandFont, _badgeFont, _subFont, _pctFont);
        }

        internal static void RenderSplashSurface(
            Graphics g,
            int w,
            int h,
            float scale,
            int pct,
            Font brandFont,
            Font badgeFont,
            Font subFont,
            Font pctFont)
        {
            Func<float, int> sc = delegate(float v) { return (int)Math.Round(v * scale); };

            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

            // Deep CRT Obsidian Background
            using (LinearGradientBrush bg = new LinearGradientBrush(
                new Rectangle(0, 0, Math.Max(1, w), Math.Max(1, h)),
                Color.FromArgb(15, 15, 22),
                Color.FromArgb(7, 8, 12),
                90f))
            {
                g.FillRectangle(bg, 0, 0, w, h);
            }

            // Subtle Horizontal CRT Scanlines
            int scanStep = Math.Max(2, sc(3f));
            using (Pen scanPen = new Pen(Color.FromArgb(34, 0, 0, 0), 1f))
            {
                for (int y = sc(4f); y < h - 1; y += scanStep)
                {
                    g.DrawLine(scanPen, 1, y, w - 2, y);
                }
            }

            // Top 3px Multi-Band VHS Spectrum Strip
            int topBarH = Math.Max(2, sc(3f));
            Color[] bandCols = new Color[]
            {
                Color.FromArgb(255, 34, 56),
                Color.FromArgb(225, 29, 116),
                Color.FromArgb(255, 102, 26),
                Color.FromArgb(255, 184, 0),
                Color.FromArgb(37, 211, 102),
                Color.FromArgb(42, 212, 255)
            };
            float[] bandStops = new float[] { 0f, 0.22f, 0.40f, 0.60f, 0.78f, 0.90f, 1.0f };
            for (int i = 0; i < bandCols.Length; i++)
            {
                int x0 = (int)Math.Round(w * bandStops[i]);
                int x1 = (int)Math.Round(w * bandStops[i + 1]);
                if (x1 > x0)
                {
                    using (SolidBrush b = new SolidBrush(bandCols[i]))
                    {
                        g.FillRectangle(b, x0, 0, x1 - x0, topBarH);
                    }
                }
            }

            // Slanted 4-Band Raster-Sliced VHS Speed Stripes (////)
            float stripeTop = 18f * scale;
            float stripeH = 24f * scale;
            float skewDx = -6.5f * scale;
            float sx = 22f * scale;
            float[] widths = new float[] { 3.2f, 4.0f, 4.8f, 5.8f };
            Color[] sCols = new Color[]
            {
                Color.FromArgb(255, 42, 62),
                Color.FromArgb(236, 34, 120),
                Color.FromArgb(255, 116, 32),
                Color.FromArgb(255, 198, 56)
            };
            for (int i = 0; i < 4; i++)
            {
                float bw = widths[i] * scale;
                PointF[] poly = new PointF[]
                {
                    new PointF(sx, stripeTop),
                    new PointF(sx + bw, stripeTop),
                    new PointF(sx + bw + skewDx, stripeTop + stripeH),
                    new PointF(sx + skewDx, stripeTop + stripeH)
                };
                using (SolidBrush sb = new SolidBrush(sCols[i]))
                {
                    g.FillPolygon(sb, poly);
                }
                sx += bw + (2.4f * scale);
            }
            // Horizontal VHS raster cuts across the slanted stripes
            using (Pen cutPen = new Pen(Color.FromArgb(14, 14, 20), Math.Max(1f, 1.1f * scale)))
            {
                for (float cy = stripeTop + (3.2f * scale); cy < stripeTop + stripeH; cy += 4.2f * scale)
                {
                    g.DrawLine(cutPen, 12f * scale, cy, sx + 4f * scale, cy);
                }
            }

            // Forward-Leaning Phosphor Wordmark ("PURESYNC") w/ Subtle RGB Chroma Fringe + Rainbow Underline
            float wordX = sx + (4f * scale);
            float wordY = 15f * scale;
            using (SolidBrush redFringe = new SolidBrush(Color.FromArgb(175, 255, 36, 56)))
            using (SolidBrush cyanFringe = new SolidBrush(Color.FromArgb(170, 42, 212, 255)))
            using (SolidBrush creamText = new SolidBrush(Color.FromArgb(255, 252, 245)))
            {
                g.DrawString("PURESYNC", brandFont, redFringe, wordX - (1.2f * scale), wordY);
                g.DrawString("PURESYNC", brandFont, cyanFringe, wordX + (1.2f * scale), wordY);
                g.DrawString("PURESYNC", brandFont, creamText, wordX, wordY);
            }

            SizeF wordSz = g.MeasureString("PURESYNC", brandFont);
            int ulX = (int)Math.Round(wordX + (2f * scale));
            int ulY = (int)Math.Round(wordY + wordSz.Height - (1f * scale));
            int ulW = Math.Max(20, (int)Math.Round(wordSz.Width - (6f * scale)));
            int ulH = Math.Max(2, sc(2.5f));
            using (LinearGradientBrush ulBrush = new LinearGradientBrush(
                new Rectangle(ulX, ulY, ulW, ulH),
                Color.FromArgb(255, 38, 56),
                Color.FromArgb(42, 212, 255),
                0f))
            {
                ColorBlend cb = new ColorBlend(5);
                cb.Colors = new Color[]
                {
                    Color.FromArgb(255, 38, 56),
                    Color.FromArgb(255, 112, 28),
                    Color.FromArgb(255, 192, 32),
                    Color.FromArgb(42, 218, 120),
                    Color.FromArgb(42, 212, 255)
                };
                cb.Positions = new float[] { 0f, 0.28f, 0.55f, 0.78f, 1f };
                ulBrush.InterpolationColors = cb;
                g.FillRectangle(ulBrush, ulX, ulY, ulW, ulH);
            }

            // Top-Right Cyan VFD Deck Badge ("SP · HI-FI")
            string deckTxt = "SP \u00B7 HI-FI";
            SizeF deckSz = g.MeasureString(deckTxt, badgeFont);
            int badgePadX = sc(6f);
            int badgePadY = sc(3f);
            int badgeW = (int)Math.Ceiling(deckSz.Width) + badgePadX * 2;
            int badgeH = (int)Math.Ceiling(deckSz.Height) + badgePadY * 2;
            int badgeX = w - sc(18f) - badgeW;
            int badgeY = sc(19f);
            using (SolidBrush badgeBg = new SolidBrush(Color.FromArgb(190, 7, 20, 28)))
            using (Pen badgePen = new Pen(Color.FromArgb(92, 76, 228, 255), 1f))
            using (SolidBrush badgeFg = new SolidBrush(Color.FromArgb(76, 228, 255)))
            {
                g.FillRectangle(badgeBg, badgeX, badgeY, badgeW, badgeH);
                g.DrawRectangle(badgePen, badgeX, badgeY, badgeW, badgeH);
                g.DrawString(deckTxt, badgeFont, badgeFg, badgeX + badgePadX, badgeY + badgePadY);
            }

            // Status Line + Glowing Tabular Percentage Readout
            float subY = 58f * scale;
            using (SolidBrush mutedBrush = new SolidBrush(Color.FromArgb(172, 164, 156)))
            using (SolidBrush amberBrush = new SolidBrush(Color.FromArgb(255, 208, 92)))
            {
                g.DrawString("LOADING STANDALONE RUNTIME...", subFont, mutedBrush, 18f * scale, subY);
                string pctStr = pct.ToString() + "%";
                SizeF pctSz = g.MeasureString(pctStr, pctFont);
                g.DrawString(pctStr, pctFont, amberBrush, w - (18f * scale) - pctSz.Width, subY - (0.5f * scale));
            }

            // Recessed VHS Phosphor Progress Track + Step Pick-Point Ticks
            int barX = sc(18f);
            int barY = sc(82f);
            int barW = w - sc(36f);
            int barH = Math.Max(5, sc(6f));
            using (SolidBrush wellBrush = new SolidBrush(Color.FromArgb(5, 6, 10)))
            using (Pen wellPen = new Pen(Color.FromArgb(44, 255, 236, 210), 1f))
            {
                g.FillRectangle(wellBrush, barX, barY, barW, barH);
                g.DrawRectangle(wellPen, barX, barY, barW, barH);
            }

            int fillW = (int)Math.Round(((barW - 2) * Math.Max(0, Math.Min(100, pct))) / 100.0);
            if (fillW > 0)
            {
                Rectangle fillRect = new Rectangle(barX + 1, barY + 1, Math.Max(2, fillW), Math.Max(2, barH - 2));
                using (LinearGradientBrush fillBrush = new LinearGradientBrush(
                    new Rectangle(barX, barY, Math.Max(4, barW), barH),
                    Color.FromArgb(230, 41, 59),
                    Color.FromArgb(255, 204, 70),
                    0f))
                {
                    ColorBlend fcb = new ColorBlend(3);
                    fcb.Colors = new Color[]
                    {
                        Color.FromArgb(230, 41, 59),
                        Color.FromArgb(255, 109, 36),
                        Color.FromArgb(255, 208, 76)
                    };
                    fcb.Positions = new float[] { 0f, 0.52f, 1f };
                    fillBrush.InterpolationColors = fcb;
                    g.FillRectangle(fillBrush, fillRect);
                }

                // Bright Cream Phosphor Leading Head
                int headW = Math.Max(2, sc(2.5f));
                int headX = barX + 1 + fillRect.Width - headW;
                if (headX >= barX + 1)
                {
                    using (SolidBrush headBrush = new SolidBrush(Color.FromArgb(235, 255, 248, 220)))
                    {
                        g.FillRectangle(headBrush, headX, barY + 1, headW, Math.Max(2, barH - 2));
                    }
                }
            }

            // 21 Evenly Spaced Pick-Point Ticks underneath the Progress Track (every 5%)
            int tickY = barY + barH + Math.Max(2, sc(3f));
            for (int t = 0; t <= 20; t++)
            {
                int tx = barX + (int)Math.Round((barW * t) / 20.0);
                bool major = (t % 5) == 0;
                int th = major ? Math.Max(3, sc(4f)) : Math.Max(2, sc(2.5f));
                bool lit = (t * 5) <= pct;
                Color tc = lit
                    ? Color.FromArgb(215, 255, 152, 48)
                    : Color.FromArgb(major ? 96 : 54, 255, 236, 210);
                using (Pen tp = new Pen(tc, Math.Max(1f, 1.3f * scale)))
                {
                    g.DrawLine(tp, tx, tickY, tx, tickY + th);
                }
            }

            // Outer Warm CRT Chassis Bezel
            using (Pen borderPen = new Pen(Color.FromArgb(46, 255, 232, 204), 1f))
            {
                g.DrawRectangle(borderPen, 0, 0, w - 1, h - 1);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _brandFont.Dispose();
                _badgeFont.Dispose();
                _subFont.Dispose();
                _pctFont.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        private const int ASFW_ANY = -1;

        private const int FOOTER_SIZE = 64;

        [STAThread]
        private static int Main(string[] args)
        {
            bool waitAndPipe = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--smoke-test" || args[i] == "--wait")
                {
                    waitAndPipe = true;
                    break;
                }
            }

            if (!waitAndPipe)
            {
                try { SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
            }

            try
            {
                string selfPath = Process.GetCurrentProcess().MainModule.FileName;
                long zipOffset;
                long zipLength;
                string buildHash;
                string editionSlug;

                using (FileStream fs = new FileStream(selfPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length < FOOTER_SIZE + 64)
                    {
                        ShowFatal("PureSync payload footer is missing.", waitAndPipe);
                        return 2;
                    }
                    fs.Seek(-FOOTER_SIZE, SeekOrigin.End);
                    byte[] footer = new byte[FOOTER_SIZE];
                    int read = 0;
                    while (read < FOOTER_SIZE)
                    {
                        int n = fs.Read(footer, read, FOOTER_SIZE - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    string magic = Encoding.ASCII.GetString(footer, 0, 8);
                    if (magic != "PSYNCSFX")
                    {
                        ShowFatal("PureSync standalone archive signature mismatch.", waitAndPipe);
                        return 2;
                    }
                    zipOffset = BitConverter.ToInt64(footer, 8);
                    zipLength = BitConverter.ToInt64(footer, 16);
                    buildHash = Encoding.ASCII.GetString(footer, 24, 16).Trim('\0', ' ');
                    editionSlug = Encoding.UTF8.GetString(footer, 40, 24).Trim('\0', ' ');
                }

                string productName = GetProductName();
                string innerExeName = productName + ".exe";

                string runtimeBase = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PureSync",
                    "runtime"
                );
                string cacheDir = Path.Combine(runtimeBase, editionSlug + "-" + buildHash);
                string readyMarker = Path.Combine(cacheDir, ".ready");
                string innerExePath = Path.Combine(cacheDir, innerExeName);

                // If an older buildHash of this edition is sitting in the System Tray, close it so the new build opens
                if (!waitAndPipe)
                {
                    TerminateStaleEditionInstances(runtimeBase, editionSlug, innerExePath);
                }

                // Instant fast path (<15ms on 2nd+ launch)
                if (File.Exists(readyMarker) && File.Exists(innerExePath))
                {
                    return LaunchInner(innerExePath, args, waitAndPipe);
                }

                bool createdNew;
                string mutexName = "Local\\PureSyncSfx_" + editionSlug + "_" + buildHash;
                using (Mutex mtx = new Mutex(false, mutexName, out createdNew))
                {
                    try { mtx.WaitOne(); } catch (AbandonedMutexException) { }
                    try
                    {
                        if (!File.Exists(readyMarker) || !File.Exists(innerExePath))
                        {
                            Directory.CreateDirectory(runtimeBase);
                            CleanupOldCaches(runtimeBase, editionSlug, cacheDir);

                            Action<Action<int>> extractJob = delegate(Action<int> onProgress)
                            {
                                ExtractPayload(selfPath, zipOffset, zipLength, cacheDir, readyMarker, onProgress);
                            };

                            if (waitAndPipe)
                            {
                                extractJob(delegate(int _p) { });
                            }
                            else
                            {
                                using (SplashForm splash = new SplashForm(extractJob))
                                {
                                    Application.Run(splash);
                                    if (splash.ExtractionError != null)
                                    {
                                        throw splash.ExtractionError;
                                    }
                                }
                            }
                        }
                    }
                    finally
                    {
                        try { mtx.ReleaseMutex(); } catch { }
                    }
                }

                return LaunchInner(innerExePath, args, waitAndPipe);
            }
            catch (Exception ex)
            {
                ShowFatal("PureSync failed to start:\n" + ex.Message, waitAndPipe);
                return 1;
            }
        }

        private static string GetProductName()
        {
            object[] attrs = Assembly.GetExecutingAssembly().GetCustomAttributes(typeof(AssemblyProductAttribute), false);
            if (attrs != null && attrs.Length > 0)
            {
                string prod = ((AssemblyProductAttribute)attrs[0]).Product;
                if (!string.IsNullOrEmpty(prod)) return prod;
            }
            return "PureSync";
        }

        private static void TerminateStaleEditionInstances(string runtimeBase, string editionSlug, string currentInnerExePath)
        {
            try
            {
                string runtimeRoot = Path.GetFullPath(runtimeBase) + Path.DirectorySeparatorChar;
                Process[] procs = Process.GetProcesses();
                for (int i = 0; i < procs.Length; i++)
                {
                    Process p = procs[i];
                    try
                    {
                        if (p.Id == Process.GetCurrentProcess().Id) continue;
                        string pName = p.ProcessName;
                        if (pName == null || pName.IndexOf("PureSync", StringComparison.OrdinalIgnoreCase) < 0) continue;
                        string exe = p.MainModule.FileName;
                        if (string.IsNullOrEmpty(exe)) continue;
                        if (string.Equals(exe, currentInnerExePath, StringComparison.OrdinalIgnoreCase)) continue;
                        if (exe.StartsWith(runtimeRoot, StringComparison.OrdinalIgnoreCase))
                        {
                            try { p.Kill(); p.WaitForExit(1500); } catch { }
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
            catch { }
        }

        private static void CleanupOldCaches(string runtimeBase, string editionSlug, string keepDir)
        {
            try
            {
                string prefix = editionSlug + "-";
                string[] dirs = Directory.GetDirectories(runtimeBase);
                for (int i = 0; i < dirs.Length; i++)
                {
                    string d = dirs[i];
                    if (string.Equals(d, keepDir, StringComparison.OrdinalIgnoreCase)) continue;
                    string name = Path.GetFileName(d);
                    if (name != null && name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        try { Directory.Delete(d, true); } catch { }
                    }
                }
            }
            catch { }
        }

        private static void ExtractPayload(
            string selfPath,
            long zipOffset,
            long zipLength,
            string targetDir,
            string readyMarker,
            Action<int> onProgress)
        {
            string tmpDir = targetDir + ".tmp-" + Process.GetCurrentProcess().Id.ToString();
            if (Directory.Exists(tmpDir))
            {
                try { Directory.Delete(tmpDir, true); } catch { }
            }
            Directory.CreateDirectory(tmpDir);

            try
            {
                using (FileStream fs = new FileStream(selfPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (SubStream sub = new SubStream(fs, zipOffset, zipLength))
                using (ZipArchive archive = new ZipArchive(sub, ZipArchiveMode.Read, false))
                {
                    int totalEntries = archive.Entries.Count;
                    long totalBytes = 0;
                    for (int i = 0; i < totalEntries; i++)
                    {
                        totalBytes += archive.Entries[i].Length;
                    }
                    if (totalBytes <= 0) totalBytes = 1;

                    long writtenBytes = 0;
                    byte[] copyBuf = new byte[65536];
                    int lastPct = 2;

                    for (int i = 0; i < totalEntries; i++)
                    {
                        ZipArchiveEntry entry = archive.Entries[i];
                        string relPath = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string outPath = Path.GetFullPath(Path.Combine(tmpDir, relPath));
                        string fullTmpRoot = Path.GetFullPath(tmpDir) + Path.DirectorySeparatorChar;
                        if (!outPath.StartsWith(fullTmpRoot, StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }

                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            Directory.CreateDirectory(outPath);
                            continue;
                        }

                        string parent = Path.GetDirectoryName(outPath);
                        if (!string.IsNullOrEmpty(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }

                        using (Stream inStream = entry.Open())
                        using (FileStream outStream = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
                        {
                            int n;
                            while ((n = inStream.Read(copyBuf, 0, copyBuf.Length)) > 0)
                            {
                                outStream.Write(copyBuf, 0, n);
                                writtenBytes += n;
                                int pct = (int)((writtenBytes * 98L) / totalBytes);
                                if (pct >= lastPct + 2)
                                {
                                    lastPct = pct;
                                    onProgress(pct);
                                }
                            }
                        }
                    }
                }

                File.WriteAllText(Path.Combine(tmpDir, ".ready"), "ok");
                if (Directory.Exists(targetDir))
                {
                    try { Directory.Delete(targetDir, true); } catch { }
                }
                Directory.Move(tmpDir, targetDir);
                onProgress(100);
            }
            catch
            {
                try { if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, true); } catch { }
                throw;
            }
        }

        private static int LaunchInner(string innerExePath, string[] args, bool waitAndPipe)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = innerExePath;
            psi.Arguments = QuoteArguments(args);
            psi.WorkingDirectory = Path.GetDirectoryName(innerExePath);
            psi.UseShellExecute = false;
            if (psi.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE"))
            {
                psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            }

            if (waitAndPipe)
            {
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process proc = Process.Start(psi))
                {
                    Stream stdout = Console.OpenStandardOutput();
                    Stream stderr = Console.OpenStandardError();
                    Thread tOut = new Thread((ThreadStart)delegate
                    {
                        try { proc.StandardOutput.BaseStream.CopyTo(stdout); stdout.Flush(); } catch { }
                    });
                    Thread tErr = new Thread((ThreadStart)delegate
                    {
                        try { proc.StandardError.BaseStream.CopyTo(stderr); stderr.Flush(); } catch { }
                    });
                    tOut.IsBackground = true;
                    tErr.IsBackground = true;
                    tOut.Start();
                    tErr.Start();
                    proc.WaitForExit();
                    tOut.Join(2000);
                    tErr.Join(2000);
                    return proc.ExitCode;
                }
            }
            else
            {
                try { AllowSetForegroundWindow(ASFW_ANY); } catch { }
                using (Process proc = Process.Start(psi))
                {
                    if (proc != null)
                    {
                        try { AllowSetForegroundWindow(proc.Id); } catch { }
                        try { proc.WaitForInputIdle(600); } catch { }
                    }
                    return 0;
                }
            }
        }

        private static string QuoteArguments(string[] args)
        {
            if (args == null || args.Length == 0) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < args.Length; i++)
            {
                if (i > 0) sb.Append(' ');
                sb.Append(QuoteSingleArg(args[i] ?? ""));
            }
            return sb.ToString();
        }

        private static string QuoteSingleArg(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '\"' }) == -1)
            {
                return arg;
            }
            StringBuilder sb = new StringBuilder();
            sb.Append('\"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '\"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('\"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('\"');
            return sb.ToString();
        }

        private static void ShowFatal(string msg, bool headless)
        {
            if (headless)
            {
                try
                {
                    byte[] bytes = Encoding.UTF8.GetBytes(msg + Environment.NewLine);
                    Console.OpenStandardError().Write(bytes, 0, bytes.Length);
                }
                catch { }
            }
            else
            {
                MessageBox.Show(msg, "PureSync", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }
}
