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
[assembly: AssemblyVersion("1.0.15.0")]
[assembly: AssemblyFileVersion("1.0.15.0")]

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
        private readonly Font _brandFont;
        private readonly Font _subFont;
        private readonly Font _pctFont;

        public Exception ExtractionError { get { return _error; } }

        public SplashForm(Action<Action<int>> work)
        {
            _work = work;
            _pct = 2;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = true;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(8, 8, 10);
            ClientSize = new Size(348, 88);
            Text = "PureSync";
            try { Icon = Icon.ExtractAssociatedIcon(Process.GetCurrentProcess().MainModule.FileName); } catch { }

            _brandFont = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            _subFont = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            _pctFont = new Font("Consolas", 8.5f, FontStyle.Bold);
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
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.FromArgb(8, 8, 10));

            using (Pen borderPen = new Pen(Color.FromArgb(32, 255, 255, 255), 1f))
            {
                g.DrawRectangle(borderPen, 0, 0, Width - 1, Height - 1);
            }

            using (Pen ringPen = new Pen(Color.FromArgb(220, 170, 104), 1.6f))
            {
                g.DrawEllipse(ringPen, 18, 19, 10, 10);
            }
            using (SolidBrush dotBrush = new SolidBrush(Color.FromArgb(242, 203, 146)))
            {
                g.FillEllipse(dotBrush, 21f, 22f, 4f, 4f);
            }

            using (SolidBrush textPrimary = new SolidBrush(Color.FromArgb(244, 244, 246)))
            using (SolidBrush textMuted = new SolidBrush(Color.FromArgb(146, 150, 163)))
            using (SolidBrush goldBright = new SolidBrush(Color.FromArgb(242, 203, 146)))
            {
                g.DrawString("P U R E S Y N C", _brandFont, textPrimary, 34f, 16f);
                g.DrawString("Preparing standalone app...", _subFont, textMuted, 18f, 41f);
                string pctStr = _pct.ToString() + "%";
                SizeF sz = g.MeasureString(pctStr, _pctFont);
                g.DrawString(pctStr, _pctFont, goldBright, Width - 18f - sz.Width, 41f);
            }

            int barX = 18;
            int barY = 65;
            int barW = Width - 36;
            int barH = 5;
            using (SolidBrush trackBrush = new SolidBrush(Color.FromArgb(22, 255, 255, 255)))
            {
                g.FillRectangle(trackBrush, barX, barY, barW, barH);
            }
            int fillW = (int)Math.Round((barW * _pct) / 100.0);
            if (fillW > 0)
            {
                using (LinearGradientBrush fillBrush = new LinearGradientBrush(
                    new Rectangle(barX, barY, Math.Max(2, fillW), barH),
                    Color.FromArgb(220, 170, 104),
                    Color.FromArgb(242, 203, 146),
                    0f))
                {
                    g.FillRectangle(fillBrush, barX, barY, fillW, barH);
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _brandFont.Dispose();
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
