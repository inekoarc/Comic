using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Comic Control Panel")]
[assembly: AssemblyProduct("漫画管理器控制面板")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

internal static class ComicLauncher
{
    [STAThread]
    private static void Main(string[] args)
    {
        bool created;
        using (var mutex = new Mutex(true, "Local\\ComicLibraryControlPanel", out created))
        {
            if (!created) { InstanceSignal.Notify(); return; }
            Native.EnableHighDpi();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string root = AppDomain.CurrentDomain.BaseDirectory;
            if (!File.Exists(Path.Combine(root, "server.js")))
            {
                MessageBox.Show("启动器旁边没有找到 server.js。", "漫画管理器", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            bool minimized = Array.IndexOf(args, "--minimized") >= 0;
            bool browser = Array.IndexOf(args, "--no-browser") < 0 && !minimized;
            Application.Run(new ComicContext(root, minimized, browser));
        }
    }
}

internal sealed class ComicContext : ApplicationContext
{
    private readonly Config config;
    private readonly ServiceHost service;
    private readonly PanelForm panel;
    private readonly NotifyIcon tray;
    private readonly System.Windows.Forms.Timer clickTimer;
    private ToolStripMenuItem lanItem, autoItem;
    private EventHandler firstShow;
    private readonly EventWaitHandle showSignal;
    private readonly RegisteredWaitHandle showWait;
    private bool exiting;

    public ComicContext(string root, bool minimized, bool browser)
    {
        config = Config.Load(root);
        service = new ServiceHost(root, config.Port, config.Lan);
        panel = new PanelForm(root, config, service);
        MainForm = panel;
        panel.HideRequested += HidePanel;
        panel.ExitRequested += Exit;
        panel.SettingsChanged += SyncChecks;
        service.Log += panel.AppendLog;
        service.Changed += panel.UpdateStatus;
        showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, InstanceSignal.Name);
        showWait = ThreadPool.RegisterWaitForSingleObject(showSignal, delegate
        {
            if (!panel.IsDisposed) panel.BeginInvoke(new Action(ShowPanel));
        }, null, Timeout.Infinite, false);

        tray = new NotifyIcon { Icon = IconFor(root), Text = "漫画管理器", Visible = true };
        tray.ContextMenuStrip = CreateMenu();
        clickTimer = new System.Windows.Forms.Timer { Interval = 230 };
        clickTimer.Tick += delegate { clickTimer.Stop(); ShowPanel(); };
        tray.MouseClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) { clickTimer.Stop(); clickTimer.Start(); } };
        tray.MouseDoubleClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) { clickTimer.Stop(); OpenLibrary(); } };

        service.Start();
        if (!minimized)
        {
            firstShow = delegate { Application.Idle -= firstShow; firstShow = null; ShowPanel(); };
            Application.Idle += firstShow;
        }
        if (browser) service.OnReady(OpenLibrary);
    }

    private ContextMenuStrip CreateMenu()
    {
        var menu = new ContextMenuStrip { Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point) };
        menu.Items.Add("显示 / 隐藏控制面板", null, delegate { if (panel.Visible) HidePanel(); else ShowPanel(); });
        menu.Items.Add("打开漫画库", null, delegate { OpenLibrary(); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("启动服务", null, delegate { service.Start(); });
        menu.Items.Add("重启服务", null, delegate { service.Restart(config.Port, config.Lan); });
        menu.Items.Add("停止服务", null, delegate { service.Stop(null); });
        menu.Items.Add(new ToolStripSeparator());
        lanItem = new ToolStripMenuItem("开启局域网访问") { CheckOnClick = true, Checked = config.Lan };
        lanItem.Click += delegate { config.Lan = lanItem.Checked; config.Save(); panel.SyncSettings(); service.Restart(config.Port, config.Lan); };
        autoItem = new ToolStripMenuItem("开机自动启动") { CheckOnClick = true, Checked = AutoStart.Enabled };
        autoItem.Click += delegate { AutoStart.Enabled = autoItem.Checked; panel.SyncSettings(); };
        menu.Items.Add(lanItem); menu.Items.Add(autoItem);
        menu.Items.Add("打开日志目录", null, delegate { Directory.CreateDirectory(service.LogDirectory); Process.Start(new ProcessStartInfo(service.LogDirectory) { UseShellExecute = true }); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出程序", null, delegate { Exit(); });
        return menu;
    }

    private static Icon IconFor(string root)
    {
        try { string file = Path.Combine(root, "assets", "favicon.ico"); return File.Exists(file) ? new Icon(file) : SystemIcons.Application; }
        catch { return SystemIcons.Application; }
    }
    private void SyncChecks() { lanItem.Checked = config.Lan; autoItem.Checked = AutoStart.Enabled; }
    private void ShowPanel() { panel.ShowInTaskbar = true; panel.Show(); if (panel.WindowState == FormWindowState.Minimized) panel.WindowState = FormWindowState.Normal; panel.Activate(); Native.SetForegroundWindow(panel.Handle); }
    private void HidePanel() { panel.Hide(); panel.ShowInTaskbar = false; }
    private void OpenLibrary() { try { Process.Start(new ProcessStartInfo(service.Url) { UseShellExecute = true }); } catch (Exception e) { panel.AppendLog("打开浏览器失败：" + e.Message); } }
    private void Exit()
    {
        if (exiting) return;
        exiting = true; tray.Visible = false; panel.PrepareExit();
        service.Stop(delegate
        {
            if (panel.IsDisposed) return;
            panel.BeginInvoke(new Action(delegate
            {
                showWait.Unregister(null);
                showSignal.Dispose();
                tray.Dispose();
                panel.Dispose();
                ExitThread();
            }));
        });
    }
}

internal static class InstanceSignal
{
    public const string Name = "Local\\ComicLibraryControlPanel.Show";
    public static void Notify()
    {
        try { using (EventWaitHandle signal = EventWaitHandle.OpenExisting(Name)) signal.Set(); }
        catch { Native.ShowExisting(); }
    }
}

internal sealed class PanelForm : Form
{
    private readonly string root;
    private readonly Config config;
    private readonly ServiceHost service;
    private Label state, detail, port, pid, uptime, cpu, memory;
    private RichTextBox logs, recent;
    private CheckBox lan, auto;
    private NumericUpDown portInput;
    private Button start, restart, stop;
    private System.Windows.Forms.Timer statusTimer, saveTimer;
    private bool syncing, exiting;
    public event Action HideRequested, ExitRequested, SettingsChanged;

    public PanelForm(string root, Config config, ServiceHost service)
    {
        this.root = root; this.config = config; this.service = service;
        Text = "漫画管理器控制面板"; Name = "ComicControlPanel"; StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi; AutoScaleDimensions = new SizeF(96F, 96F);
        MinimumSize = new Size(760, 540); Size = new Size(900, 650); BackColor = Color.FromArgb(248, 247, 245);
        Font = new Font("Microsoft YaHei UI", 9F); Icon = LoadIcon();
        var shell = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1 };
        shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 94)); shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); Controls.Add(shell);
        BuildHeader(shell);
        var tabs = new TabControl { Dock = DockStyle.Fill, Padding = new Point(18, 8) }; shell.Controls.Add(tabs, 0, 1);
        TabPage statusPage = Page("运行状态"), logPage = Page("运行日志"), settingsPage = Page("设置");
        tabs.TabPages.Add(statusPage); tabs.TabPages.Add(logPage); tabs.TabPages.Add(settingsPage);
        BuildStatus(statusPage); BuildLog(logPage); BuildSettings(settingsPage); tabs.SelectedIndex = 0;
        saveTimer = new System.Windows.Forms.Timer { Interval = 650 };
        saveTimer.Tick += delegate { saveTimer.Stop(); SavePort(); };
        lan.CheckedChanged += delegate { if (!syncing) { config.Lan = lan.Checked; config.Save(); Changed(); service.Restart(config.Port, config.Lan); } };
        portInput.ValueChanged += delegate { if (!syncing) { saveTimer.Stop(); saveTimer.Start(); } };
        auto.CheckedChanged += delegate { if (!syncing) { AutoStart.Enabled = auto.Checked; Changed(); } };
        statusTimer = new System.Windows.Forms.Timer { Interval = 1000 }; statusTimer.Tick += delegate { UpdateStatus(); }; statusTimer.Start();
        FormClosing += delegate(object sender, FormClosingEventArgs e) { if (!exiting) { e.Cancel = true; if (HideRequested != null) HideRequested(); } };
        Resize += delegate { if (!exiting && WindowState == FormWindowState.Minimized && HideRequested != null) HideRequested(); };
        AppendLog("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] 控制面板已启动。配置变更将自动保存并应用。");
    }

    private TabPage Page(string text) { return new TabPage(text) { BackColor = BackColor, Padding = new Padding(18) }; }
    private Icon LoadIcon() { try { string f = Path.Combine(root, "assets", "favicon.ico"); return File.Exists(f) ? new Icon(f) : SystemIcons.Application; } catch { return SystemIcons.Application; } }
    private static Button ButtonFor(string text, Color back, Color fore, int width) { return new Button { Text = text, Width = width, Height = 38, BackColor = back, ForeColor = fore, FlatStyle = FlatStyle.Flat, Margin = new Padding(0, 0, 12, 0), Cursor = Cursors.Hand }; }
    private static RichTextBox LogBox() { return new RichTextBox { Dock = DockStyle.Fill, ReadOnly = true, BackColor = Color.FromArgb(30, 34, 39), ForeColor = Color.FromArgb(224, 231, 236), BorderStyle = BorderStyle.None, Font = new Font("Consolas", 9F), WordWrap = false }; }

    private void BuildHeader(TableLayoutPanel shell)
    {
        var header = new TableLayoutPanel { Dock = DockStyle.Fill, BackColor = Color.White, Padding = new Padding(26, 8, 22, 8), ColumnCount = 2, RowCount = 2 };
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 258));
        header.RowStyles.Add(new RowStyle(SizeType.Absolute, 42)); header.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); shell.Controls.Add(header, 0, 0);

        var title = new Label { Text = "漫画管理器", Dock = DockStyle.Fill, AutoSize = false, Font = new Font(Font.FontFamily, 17F, FontStyle.Bold), TextAlign = ContentAlignment.MiddleLeft, Margin = new Padding(0) };
        header.Controls.Add(title, 0, 0);

        var statusLine = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = false, WrapContents = false, FlowDirection = FlowDirection.LeftToRight, Margin = new Padding(0), Padding = new Padding(2, 2, 0, 0) };
        state = new Label { Text = "● 正在启动", AutoSize = true, ForeColor = Color.FromArgb(183, 24, 52), Font = new Font(Font.FontFamily, 10F, FontStyle.Bold), Margin = new Padding(0, 0, 10, 0) };
        detail = new Label { Text = "正在连接后台服务", AutoSize = true, ForeColor = Color.DimGray, Margin = new Padding(0, 2, 0, 0) };
        statusLine.Controls.Add(state); statusLine.Controls.Add(detail); header.Controls.Add(statusLine, 0, 1);

        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = false, WrapContents = false, FlowDirection = FlowDirection.LeftToRight, Margin = new Padding(0), Padding = new Padding(0, 14, 0, 0) };
        var open = ButtonFor("打开漫画库", Color.FromArgb(183, 24, 52), Color.White, 116); open.Click += delegate { Process.Start(new ProcessStartInfo(service.Url) { UseShellExecute = true }); };
        var hide = ButtonFor("隐藏到托盘", Color.White, Color.FromArgb(70, 70, 70), 116); hide.Margin = new Padding(12, 0, 0, 0); hide.Click += delegate { if (HideRequested != null) HideRequested(); };
        actions.Controls.Add(open); actions.Controls.Add(hide); header.Controls.Add(actions, 1, 0); header.SetRowSpan(actions, 2);
    }

    private void BuildStatus(TabPage page)
    {
        var grid = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 3, ColumnCount = 1 }; grid.RowStyles.Add(new RowStyle(SizeType.Absolute, 74)); grid.RowStyles.Add(new RowStyle(SizeType.Absolute, 145)); grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); page.Controls.Add(grid);
        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(0, 8, 0, 8) };
        start = ButtonFor("启动服务", Color.FromArgb(26, 127, 87), Color.White, 122); restart = ButtonFor("重启服务", Color.FromArgb(183, 24, 52), Color.White, 122); stop = ButtonFor("停止服务", Color.White, Color.FromArgb(183, 24, 52), 122);
        start.Click += delegate { service.Start(); }; restart.Click += delegate { service.Restart(config.Port, config.Lan); }; stop.Click += delegate { service.Stop(null); };
        actions.Controls.Add(start); actions.Controls.Add(restart); actions.Controls.Add(stop); grid.Controls.Add(actions, 0, 0);
        var metrics = new TableLayoutPanel { Dock = DockStyle.Fill, BackColor = Color.White, Padding = new Padding(18), ColumnCount = 5, RowCount = 2 };
        for (int i = 0; i < 5; i++) metrics.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 20)); metrics.RowStyles.Add(new RowStyle(SizeType.Absolute, 34)); metrics.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        string[] names = { "监听端口", "进程 PID", "运行时间", "CPU 占用", "内存占用" }; var values = new Label[5];
        for (int i = 0; i < 5; i++) { metrics.Controls.Add(new Label { Text = names[i], Dock = DockStyle.Fill, ForeColor = Color.DimGray }, i, 0); values[i] = new Label { Text = "--", Dock = DockStyle.Fill, Font = new Font(Font.FontFamily, 13F, FontStyle.Bold) }; metrics.Controls.Add(values[i], i, 1); }
        port = values[0]; pid = values[1]; uptime = values[2]; cpu = values[3]; memory = values[4]; grid.Controls.Add(metrics, 0, 1);
        var recentPanel = new Panel { Dock = DockStyle.Fill, Padding = new Padding(0, 14, 0, 0) }; recent = LogBox(); recentPanel.Controls.Add(recent); recentPanel.Controls.Add(new Label { Text = "最近输出", Dock = DockStyle.Top, Height = 30, Font = new Font(Font.FontFamily, 10F, FontStyle.Bold) }); grid.Controls.Add(recentPanel, 0, 2);
    }

    private void BuildLog(TabPage page)
    {
        var grid = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2 }; grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); grid.RowStyles.Add(new RowStyle(SizeType.Absolute, 58)); page.Controls.Add(grid);
        logs = LogBox(); logs.TextChanged += delegate { recent.Text = Tail(logs.Text, 12); recent.SelectionStart = recent.TextLength; recent.ScrollToCaret(); }; grid.Controls.Add(logs, 0, 0);
        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(0, 10, 0, 0) };
        var export = ButtonFor("导出日志", Color.White, Color.FromArgb(60, 60, 60), 110); var clear = ButtonFor("清理日志", Color.White, Color.FromArgb(183, 24, 52), 110); var folder = ButtonFor("打开日志目录", Color.White, Color.FromArgb(60, 60, 60), 140);
        export.Click += delegate { Export(); }; clear.Click += delegate { service.ClearLog(); logs.Clear(); }; folder.Click += delegate { Directory.CreateDirectory(service.LogDirectory); Process.Start(new ProcessStartInfo(service.LogDirectory) { UseShellExecute = true }); };
        actions.Controls.Add(export); actions.Controls.Add(clear); actions.Controls.Add(folder); grid.Controls.Add(actions, 0, 1);
    }

    private void BuildSettings(TabPage page)
    {
        var grid = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, RowCount = 5, BackColor = Color.White, Padding = new Padding(24) }; grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 62)); grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 38)); page.Controls.Add(grid);
        Setting(grid, 0, "局域网访问", "允许同一网络中的手机和其他设备访问漫画库"); lan = new CheckBox { Text = "开启", AutoSize = true, Anchor = AnchorStyles.Left, Checked = config.Lan }; grid.Controls.Add(lan, 1, 0);
        Setting(grid, 1, "监听端口", "修改后自动保存并重启服务"); portInput = new NumericUpDown { Minimum = 1024, Maximum = 65535, Value = config.Port, Width = 140, Anchor = AnchorStyles.Left, Font = new Font(Font.FontFamily, 11F) }; grid.Controls.Add(portInput, 1, 1);
        Setting(grid, 2, "开机自动启动", "登录 Windows 后直接在系统托盘运行"); auto = new CheckBox { Text = "开启", AutoSize = true, Anchor = AnchorStyles.Left, Checked = AutoStart.Enabled }; grid.Controls.Add(auto, 1, 2);
        Setting(grid, 3, "配置文件", Path.Combine(root, "data", "config.json")); var folder = ButtonFor("打开所在目录", Color.White, Color.FromArgb(60, 60, 60), 140); folder.Click += delegate { Process.Start(new ProcessStartInfo(Path.Combine(root, "data")) { UseShellExecute = true }); }; grid.Controls.Add(folder, 1, 3);
        Setting(grid, 4, "托盘行为", "关闭或最小化面板时服务继续运行；从托盘退出才会停止服务"); var exit = ButtonFor("退出并停止服务", Color.White, Color.FromArgb(183, 24, 52), 160); exit.Click += delegate { if (ExitRequested != null) ExitRequested(); }; grid.Controls.Add(exit, 1, 4);
    }

    private static void Setting(TableLayoutPanel grid, int row, string title, string description)
    {
        grid.RowStyles.Add(new RowStyle(SizeType.Absolute, 78)); var box = new Panel { Dock = DockStyle.Fill };
        box.Controls.Add(new Label { Text = description, Dock = DockStyle.Bottom, Height = 32, ForeColor = Color.DimGray, AutoEllipsis = true }); box.Controls.Add(new Label { Text = title, Dock = DockStyle.Top, Height = 30, Font = new Font(grid.Font.FontFamily, 10F, FontStyle.Bold) }); grid.Controls.Add(box, 0, row);
    }
    private static string Tail(string text, int count) { string[] lines = text.Replace("\r", "").Split('\n'); int start = Math.Max(0, lines.Length - count - 1); return string.Join(Environment.NewLine, lines, start, lines.Length - start); }
    private void Changed() { if (SettingsChanged != null) SettingsChanged(); }
    private void SavePort() { int value = Decimal.ToInt32(portInput.Value); if (value != config.Port) { config.Port = value; config.Save(); Changed(); service.Restart(config.Port, config.Lan); } }

    public void AppendLog(string line)
    {
        if (IsDisposed) return; if (InvokeRequired) { BeginInvoke(new Action<string>(AppendLog), line); return; }
        logs.AppendText(line + Environment.NewLine); if (logs.TextLength > 500000) logs.Text = logs.Text.Substring(logs.TextLength - 350000); logs.SelectionStart = logs.TextLength; logs.ScrollToCaret();
    }
    public void UpdateStatus()
    {
        if (IsDisposed) return; if (InvokeRequired) { BeginInvoke(new Action(UpdateStatus)); return; }
        Snapshot s = service.Snapshot(); state.Text = s.Running ? "● 服务运行中" : (s.Busy ? "● 正在切换" : "● 服务已停止"); state.ForeColor = s.Running ? Color.FromArgb(26, 127, 87) : Color.FromArgb(183, 24, 52); detail.Text = s.Description;
        port.Text = config.Port.ToString(); pid.Text = s.Pid > 0 ? s.Pid.ToString() : "--"; uptime.Text = s.Uptime; cpu.Text = s.Cpu; memory.Text = s.Memory;
        start.Enabled = !s.Running && !s.Busy; restart.Enabled = !s.Busy; stop.Enabled = s.Running && !s.Busy;
    }
    public void SyncSettings() { syncing = true; lan.Checked = config.Lan; portInput.Value = config.Port; auto.Checked = AutoStart.Enabled; syncing = false; Changed(); }
    private void Export() { using (var dialog = new SaveFileDialog { Filter = "日志文件 (*.log)|*.log|文本文件 (*.txt)|*.txt", FileName = "comic-control-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".log" }) if (dialog.ShowDialog(this) == DialogResult.OK) File.WriteAllText(dialog.FileName, logs.Text, new UTF8Encoding(false)); }
    public void PrepareExit() { exiting = true; statusTimer.Stop(); saveTimer.Stop(); Hide(); }
}

internal sealed class Config
{
    private readonly string path;
    private readonly Dictionary<string, object> json;
    public int Port { get; set; }
    public bool Lan { get; set; }
    private Config(string path, Dictionary<string, object> json)
    {
        this.path = path; this.json = json; object value; int parsed;
        Port = json.TryGetValue("port", out value) && int.TryParse(Convert.ToString(value), out parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 9000;
        Lan = json.TryGetValue("accessMode", out value) && Convert.ToString(value) == "lan";
    }
    public static Config Load(string root)
    {
        string path = Path.Combine(root, "data", "config.json"); Dictionary<string, object> json = null;
        try { if (File.Exists(path)) json = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>; } catch { }
        return new Config(path, json ?? new Dictionary<string, object>());
    }
    public void Save()
    {
        json["port"] = Port; json["accessMode"] = Lan ? "lan" : "local"; Directory.CreateDirectory(Path.GetDirectoryName(path));
        string temporary = path + ".tmp"; File.WriteAllText(temporary, JsonFormat.Format(new JavaScriptSerializer().Serialize(json)) + Environment.NewLine, new UTF8Encoding(false)); File.Copy(temporary, path, true); File.Delete(temporary);
    }
}

internal sealed class ServiceHost
{
    private readonly string root;
    private readonly object gate = new object();
    private readonly List<Action> ready = new List<Action>();
    private Process process;
    private string token;
    private int port, pendingPort;
    private bool lan, busy, pendingRestart, pendingLan;
    private DateTime started, cpuTime;
    private DateTime lanAddressChecked;
    private TimeSpan previousCpu;
    private string cachedLanAddress;
    public event Action<string> Log;
    public event Action Changed;
    public string LogDirectory { get { return Path.Combine(root, "data", "logs"); } }
    public string LogFile { get { return Path.Combine(LogDirectory, "control-panel.log"); } }
    public string Url { get { return "http://127.0.0.1:" + port + "/#home"; } }

    public ServiceHost(string root, int port, bool lan) { this.root = root; this.port = port; this.lan = lan; Directory.CreateDirectory(LogDirectory); RotateLog(); }
    public void Start()
    {
        lock (gate) { if (busy || Alive(process)) return; busy = true; }
        ThreadPool.QueueUserWorkItem(delegate
        {
            try
            {
                int existing = Native.ListenerPid(port);
                if (existing > 0 && Healthy(port)) { process = GetProcess(existing); started = process == null ? DateTime.Now : StartTime(process); Write("检测到已运行的漫画服务，已接管状态监控（PID " + existing + "）。"); Complete(); FireReady(); return; }
                if (existing > 0) throw new InvalidOperationException("端口 " + port + " 已被其他程序占用（PID " + existing + "）。");
                StartNode(); if (!WaitHealthy(port, 40)) throw new InvalidOperationException("服务未能在端口 " + port + " 上正常启动。请查看日志。");
                Write("服务已就绪：" + Url + (lan ? "（局域网访问已开启）" : "")); Complete(); FireReady();
            }
            catch (Exception e) { Write("启动失败：" + e.Message); Complete(); }
        });
    }
    private void StartNode()
    {
        string localNode = Path.Combine(root, "node.exe"); var info = new ProcessStartInfo { FileName = File.Exists(localNode) ? localNode : "node", Arguments = "\"" + Path.Combine(root, "server.js") + "\"", WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        token = Guid.NewGuid().ToString("N"); info.EnvironmentVariables["HOST"] = lan ? "0.0.0.0" : "127.0.0.1"; info.EnvironmentVariables["PORT"] = port.ToString(); info.EnvironmentVariables["COMIC_CONTROL_TOKEN"] = token;
        process = new Process { StartInfo = info, EnableRaisingEvents = true }; process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Write(e.Data); }; process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Write("[错误] " + e.Data); }; process.Exited += delegate { Write("后台服务进程已退出。"); Notify(); };
        try { if (!process.Start()) throw new InvalidOperationException("无法创建 Node.js 服务进程。"); } catch (System.ComponentModel.Win32Exception) { throw new InvalidOperationException("未找到 Node.js。请安装 Node.js，或将 node.exe 放到项目根目录。"); }
        started = cpuTime = DateTime.Now; previousCpu = TimeSpan.Zero; process.BeginOutputReadLine(); process.BeginErrorReadLine(); Write("正在启动服务（PID " + process.Id + "，端口 " + port + "）...");
    }
    public void Restart(int newPort, bool newLan)
    {
        lock (gate) { if (busy) { pendingRestart = true; pendingPort = newPort; pendingLan = newLan; Write("服务正在切换，新的设置已排队等待应用。"); return; } busy = true; }
        Write("正在重启服务..."); StopCore(delegate { port = newPort; lan = newLan; lock (gate) busy = false; Start(); }); Notify();
    }
    public void Stop(Action done)
    {
        lock (gate)
        {
            if (busy) { pendingRestart = false; ThreadPool.QueueUserWorkItem(delegate { for (int i = 0; i < 120; i++) { Thread.Sleep(100); lock (gate) if (!busy) { Stop(done); return; } } if (done != null) done(); }); return; }
            busy = true;
        }
        StopCore(delegate { Complete(); if (done != null) done(); });
    }
    private void StopCore(Action done)
    {
        ThreadPool.QueueUserWorkItem(delegate
        {
            Process target = Alive(process) ? process : null; int id = target != null ? target.Id : Native.ListenerPid(port);
            if (id <= 0) { process = null; Write("服务已经停止。"); if (done != null) done(); return; }
            Write("正在优雅停止服务（PID " + id + "）..."); bool requested = !string.IsNullOrEmpty(token) && Shutdown(port, token); target = target ?? GetProcess(id);
            if (target != null && !WaitExit(target, requested ? 6000 : 1200)) { Write(requested ? "服务未及时退出，正在强制结束。" : "正在结束旧服务进程以接管管理。"); try { target.Kill(); target.WaitForExit(3000); } catch (Exception e) { Write("结束进程失败：" + e.Message); } }
            process = null; token = null; Write("服务已停止。"); if (done != null) done();
        });
    }
    private void Complete()
    {
        bool again; int nextPort; bool nextLan;
        lock (gate) { busy = false; again = pendingRestart; nextPort = pendingPort; nextLan = pendingLan; pendingRestart = false; }
        Notify(); if (again) Restart(nextPort, nextLan);
    }
    public void OnReady(Action action) { if (Healthy(port)) action(); else lock (ready) ready.Add(action); }
    private void FireReady() { Action[] list; lock (ready) { list = ready.ToArray(); ready.Clear(); } foreach (Action action in list) try { action(); } catch { } }
    private void Notify() { Action action = Changed; if (action != null) action(); }

    public Snapshot Snapshot()
    {
        Process active = Alive(process) ? process : GetProcess(Native.ListenerPid(port)); bool running = active != null; int id = running ? active.Id : 0; string cpu = "--", memory = "--", uptime = "--";
        if (running) try { active.Refresh(); DateTime now = DateTime.Now; TimeSpan total = active.TotalProcessorTime; double seconds = (now - cpuTime).TotalSeconds; if (seconds > .2) cpu = Math.Max(0, (total - previousCpu).TotalSeconds / seconds / Environment.ProcessorCount * 100).ToString("0.0") + "%"; previousCpu = total; cpuTime = now; memory = (active.WorkingSet64 / 1048576d).ToString("0.0") + " MB"; TimeSpan elapsed = now - (started == DateTime.MinValue ? StartTime(active) : started); uptime = elapsed.TotalDays >= 1 ? ((int)elapsed.TotalDays) + "天 " + elapsed.ToString("hh\\:mm\\:ss") : elapsed.ToString("hh\\:mm\\:ss"); } catch { }
        bool changing; lock (gate) changing = busy; return new Snapshot { Running = running, Busy = changing, Pid = id, Cpu = cpu, Memory = memory, Uptime = uptime, Description = changing ? "正在应用服务变更" : (running ? (lan ? "局域网共享 · " + LanUrl() : "仅本机访问 · " + Url) : "后台服务未运行") };
    }
    public void Write(string message) { string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message; try { Directory.CreateDirectory(LogDirectory); File.AppendAllText(LogFile, line + Environment.NewLine, new UTF8Encoding(false)); } catch { } Action<string> output = Log; if (output != null) output(line); }
    public void ClearLog() { try { if (File.Exists(LogFile)) File.Delete(LogFile); } catch { } Write("运行日志已清理。"); }
    private void RotateLog() { try { if (File.Exists(LogFile) && new FileInfo(LogFile).Length >= 5242880) File.Move(LogFile, Path.Combine(LogDirectory, "control-panel-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".log")); } catch { } }
    private static bool Healthy(int port) { try { var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/sync-progress"); request.Timeout = request.ReadWriteTimeout = 600; using (var response = (HttpWebResponse)request.GetResponse()) return (int)response.StatusCode < 500; } catch { return false; } }
    private static bool WaitHealthy(int port, int attempts) { for (int i = 0; i < attempts; i++) { Thread.Sleep(250); if (Healthy(port)) return true; } return false; }
    private static bool Shutdown(int port, string token) { try { var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/admin/shutdown"); request.Method = "POST"; request.ContentLength = 0; request.Timeout = 1200; request.Headers["X-Comic-Control-Token"] = token; using (var response = (HttpWebResponse)request.GetResponse()) return response.StatusCode == HttpStatusCode.Accepted; } catch { return false; } }
    private static bool WaitExit(Process p, int ms) { try { return p.WaitForExit(ms); } catch { return true; } }
    private static bool Alive(Process p) { try { return p != null && !p.HasExited; } catch { return false; } }
    private static Process GetProcess(int id) { try { return id > 0 ? Process.GetProcessById(id) : null; } catch { return null; } }
    private static DateTime StartTime(Process p) { try { return p.StartTime; } catch { return DateTime.Now; } }
    private string LanUrl()
    {
        if ((DateTime.Now - lanAddressChecked).TotalSeconds >= 5 || string.IsNullOrEmpty(cachedLanAddress))
        {
            cachedLanAddress = FindLanAddress(); lanAddressChecked = DateTime.Now;
        }
        return "http://" + (string.IsNullOrEmpty(cachedLanAddress) ? "127.0.0.1" : cachedLanAddress) + ":" + port + "/#home";
    }
    private static string FindLanAddress()
    {
        string fallback = null;
        try
        {
            foreach (NetworkInterface network in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (network.OperationalStatus != OperationalStatus.Up || network.NetworkInterfaceType == NetworkInterfaceType.Loopback || network.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                IPInterfaceProperties properties = network.GetIPProperties(); bool hasGateway = false;
                foreach (GatewayIPAddressInformation gateway in properties.GatewayAddresses) if (gateway.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(gateway.Address) && !gateway.Address.Equals(IPAddress.Any)) { hasGateway = true; break; }
                foreach (UnicastIPAddressInformation item in properties.UnicastAddresses)
                {
                    IPAddress address = item.Address; if (address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(address)) continue;
                    byte[] bytes = address.GetAddressBytes(); if (bytes[0] == 169 && bytes[1] == 254) continue;
                    string value = address.ToString(); if (hasGateway && IsPrivateIpv4(bytes)) return value; if (fallback == null) fallback = value;
                }
            }
        }
        catch { }
        return fallback;
    }
    private static bool IsPrivateIpv4(byte[] bytes) { return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) || (bytes[0] == 192 && bytes[1] == 168); }
}

internal sealed class Snapshot { public bool Running, Busy; public int Pid; public string Cpu, Memory, Uptime, Description; }

internal static class AutoStart
{
    private const string Key = "Software\\Microsoft\\Windows\\CurrentVersion\\Run", Name = "ComicLibraryControlPanel";
    public static bool Enabled
    {
        get { try { using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Key)) return key != null && key.GetValue(Name) != null; } catch { return false; } }
        set { using (RegistryKey key = Registry.CurrentUser.CreateSubKey(Key)) { if (value) key.SetValue(Name, "\"" + Application.ExecutablePath + "\" --minimized --no-browser"); else key.DeleteValue(Name, false); } }
    }
}

internal static class JsonFormat
{
    public static string Format(string json)
    {
        var output = new StringBuilder(); bool quoted = false, escaped = false; int depth = 0;
        foreach (char c in json) { if (escaped) { output.Append(c); escaped = false; } else if (c == '\\' && quoted) { output.Append(c); escaped = true; } else if (c == '"') { quoted = !quoted; output.Append(c); } else if (quoted) output.Append(c); else if (c == '{' || c == '[') { output.Append(c).AppendLine().Append(new string(' ', ++depth * 2)); } else if (c == '}' || c == ']') { output.AppendLine().Append(new string(' ', --depth * 2)).Append(c); } else if (c == ',') output.Append(c).AppendLine().Append(new string(' ', depth * 2)); else if (c == ':') output.Append(": "); else if (!char.IsWhiteSpace(c)) output.Append(c); }
        return output.ToString();
    }
}

internal static class Native
{
    private const int AF_INET = 2, LISTENERS = 3;
    [DllImport("iphlpapi.dll", SetLastError = true)] private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")] private static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr handle, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string className, string title);
    public static void EnableHighDpi()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { } catch (DllNotFoundException) { }
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch (EntryPointNotFoundException) { } catch (DllNotFoundException) { }
        try { SetProcessDPIAware(); } catch { }
    }
    public static int ListenerPid(int port)
    {
        int size = 0; GetExtendedTcpTable(IntPtr.Zero, ref size, true, AF_INET, LISTENERS, 0); IntPtr memory = Marshal.AllocHGlobal(size);
        try { if (GetExtendedTcpTable(memory, ref size, true, AF_INET, LISTENERS, 0) != 0) return 0; int count = Marshal.ReadInt32(memory); IntPtr row = IntPtr.Add(memory, 4); for (int i = 0; i < count; i++, row = IntPtr.Add(row, 24)) { int value = Marshal.ReadInt32(row, 8); int local = ((value & 255) << 8) | ((value >> 8) & 255); if (local == port) return Marshal.ReadInt32(row, 20); } } finally { Marshal.FreeHGlobal(memory); }
        return 0;
    }
    public static void ShowExisting() { IntPtr handle = FindWindow(null, "漫画管理器控制面板"); if (handle != IntPtr.Zero) { ShowWindow(handle, 9); SetForegroundWindow(handle); } }
}
