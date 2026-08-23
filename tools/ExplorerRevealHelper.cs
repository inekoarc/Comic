using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

internal static class ExplorerRevealHelper
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length < 1 || String.IsNullOrWhiteSpace(args[0])) return 2;

        string targetPath;
        try { targetPath = Path.GetFullPath(args[0]); }
        catch { return 2; }
        if (!File.Exists(targetPath) && !Directory.Exists(targetPath)) return 3;

        string folderPath = File.Exists(targetPath)
            ? Path.GetDirectoryName(targetPath)
            : Directory.GetParent(targetPath) == null
                ? targetPath
                : Directory.GetParent(targetPath).FullName;
        try
        {
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = "explorer.exe";
            info.Arguments = "/select,\"" + targetPath + "\"";
            info.UseShellExecute = true;
            info.WindowStyle = ProcessWindowStyle.Normal;
            Process.Start(info);

            IntPtr explorerWindow = IntPtr.Zero;
            for (int attempt = 0; attempt < 60 && explorerWindow == IntPtr.Zero; attempt++)
            {
                Thread.Sleep(50);
                explorerWindow = FindExplorerWindow(folderPath);
            }
            if (explorerWindow == IntPtr.Zero) return 5;

            ActivateWindowOnce(explorerWindow);
            return 0;
        }
        catch
        {
            return 4;
        }
    }

    private static IntPtr FindExplorerWindow(string targetFolder)
    {
        object shell = null;
        object windows = null;
        try
        {
            Type shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType == null) return IntPtr.Zero;
            shell = Activator.CreateInstance(shellType);
            windows = shellType.InvokeMember("Windows", BindingFlags.InvokeMethod, null, shell, null);
            int count = Convert.ToInt32(windows.GetType().InvokeMember(
                "Count", BindingFlags.GetProperty, null, windows, null));
            string expected = NormalizeFolderPath(targetFolder);

            for (int index = count - 1; index >= 0; index--)
            {
                object window = null;
                try
                {
                    window = windows.GetType().InvokeMember(
                        "Item", BindingFlags.InvokeMethod, null, windows, new object[] { index });
                    if (window == null) continue;
                    string locationUrl = Convert.ToString(window.GetType().InvokeMember(
                        "LocationURL", BindingFlags.GetProperty, null, window, null));
                    if (String.IsNullOrWhiteSpace(locationUrl)
                        || !locationUrl.StartsWith("file:", StringComparison.OrdinalIgnoreCase)) continue;

                    string actual = NormalizeFolderPath(new Uri(locationUrl).LocalPath);
                    if (!String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase)) continue;
                    long hwnd = Convert.ToInt64(window.GetType().InvokeMember(
                        "HWND", BindingFlags.GetProperty, null, window, null));
                    return new IntPtr(hwnd);
                }
                catch
                {
                }
                finally
                {
                    if (window != null && Marshal.IsComObject(window))
                        Marshal.FinalReleaseComObject(window);
                }
            }
        }
        catch
        {
        }
        finally
        {
            if (windows != null && Marshal.IsComObject(windows)) Marshal.FinalReleaseComObject(windows);
            if (shell != null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
        }
        return IntPtr.Zero;
    }

    private static string NormalizeFolderPath(string value)
    {
        if (String.IsNullOrWhiteSpace(value)) return "";
        try
        {
            return Path.GetFullPath(value).TrimEnd(
                Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        }
        catch
        {
            return value.TrimEnd('\\', '/');
        }
    }

    private static void ActivateWindowOnce(IntPtr window)
    {
        ShowWindowAsync(window, SW_RESTORE);
        IntPtr foreground = GetForegroundWindow();
        uint foregroundThread = foreground == IntPtr.Zero
            ? 0
            : GetWindowThreadProcessId(foreground, IntPtr.Zero);
        uint currentThread = GetCurrentThreadId();
        bool attached = foregroundThread != 0
            && foregroundThread != currentThread
            && AttachThreadInput(currentThread, foregroundThread, true);
        try
        {
            SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            BringWindowToTop(window);
            SetForegroundWindow(window);
        }
        finally
        {
            if (attached) AttachThreadInput(currentThread, foregroundThread, false);
        }
    }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(
        IntPtr hWnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    private const int SW_RESTORE = 9;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
}
