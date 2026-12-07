using System;
using System.Diagnostics.CodeAnalysis;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using CefSharp;
using CefSharp.WinForms;
using NLog;

namespace VRCX
{
    [SuppressMessage("Interoperability", "CA1416:Validate platform compatibility")]
    public partial class MainForm : WinformBase
    {
        public static MainForm Instance;
        public static NativeWindow nativeWindow;
        private static readonly Logger logger = LogManager.GetCurrentClassLogger();
        public ChromiumWebBrowser Browser;
        private readonly Icon _appIcon;
        private readonly Icon _appIconNoty;
        private readonly Timer _saveTimer;
        // initialised as a field, not in the constructor body: InitializeComponent raises Resize
        // while it restores the saved window state, which is before the body has run
        private readonly Timer _energyTimer = new() { Interval = 3000 };
        private bool _energySavingActive;
        private bool _energySavingScheduled;
        private int LastLocationX;
        private int LastLocationY;
        private int LastSizeWidth;
        private int LastSizeHeight;
        private FormWindowState LastWindowStateToRestore = FormWindowState.Normal;

        public MainForm()
        {
            Instance = this;
            InitializeComponent();
            nativeWindow = NativeWindow.FromHandle(this.Handle);

            // adding a 5s delay here to avoid excessive writes to disk
            _saveTimer = new Timer();
            _saveTimer.Interval = 5000;
            _saveTimer.Tick += SaveTimer_Tick;
            // one-shot delay before we stop painting, so flicking the window in and out of the
            // tray does not toggle the browser visibility back and forth
            _energyTimer.Tick += EnergyTimer_Tick;
            try
            {
                var path = Path.GetDirectoryName(Environment.ProcessPath) ?? string.Empty;
                _appIcon = new Icon(Path.Combine(path, "VRCX-Candy.ico"));
                _appIconNoty = new Icon(Path.Combine(path, "VRCX-Candy_notify.ico"));
                Icon = _appIcon;
                TrayIcon.Icon = _appIcon;
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }

            Browser = new ChromiumWebBrowser(Program.LaunchDebug ? "http://localhost:9000/index.html" : "file://vrcx/index.html")
            {
                DragHandler = new CustomDragHandler(),
                MenuHandler = new CustomMenuHandler(),
                DownloadHandler = new CustomDownloadHandler(),
                RequestHandler = new CustomRequestHandler(),
                BrowserSettings =
                {
                    DefaultEncoding = "UTF-8",
                },
                RenderProcessMessageHandler = PlatformRenderProcessMessageHandler.Instance,
                Dock = DockStyle.Fill
            };
            Browser.IsBrowserInitializedChanged += (_, _) =>
            {
                if (Program.LaunchDebug)
                    Browser.ShowDevTools();
                // the window may already be hidden (start as minimized / close to tray), so the
                // renderer needs to be told its current state as soon as it can hear us
                if (Browser.IsBrowserInitialized)
                    SyncEnergySaving();
            };
            Browser.AddressChanged += (_, addressChangedEventArgs) =>
            {
                logger.Debug("Address changed: " + addressChangedEventArgs.Address);
            };
            Browser.LoadingStateChanged += (_, loadingFailedEventArgs) =>
            {
                if (loadingFailedEventArgs.IsLoading)
                    logger.Debug("Loading page");
                else
                    logger.Debug("Loaded page: " + loadingFailedEventArgs.Browser.MainFrame.Url);
            };
            Browser.ConsoleMessage += (_, consoleMessageEventArgs) =>
            {
                logger.Debug(consoleMessageEventArgs.Message + " (" + consoleMessageEventArgs.Source + ":" + consoleMessageEventArgs.Line + ")");
            };
            Browser.GotFocus += (_, _) =>
            {
                if (Browser != null && !Browser.IsLoading && Browser.CanExecuteJavascriptInMainFrame)
                    Browser.ExecuteScriptAsync("window?.$pinia?.vrcx?.onBrowserFocus();");
            };
            Deactivate += (_, _) =>
            {
                if (Browser != null && !Browser.IsLoading && Browser.CanExecuteJavascriptInMainFrame)
                    Browser.ExecuteScriptAsync("window?.$pinia?.vrcx?.onBrowserBlur();");
            };

            JavascriptBindings.ApplyAppJavascriptBindings(Browser.JavascriptObjectRepository);
            Controls.Add(Browser);
        }

        private void MainForm_Load(object sender, System.EventArgs e)
        {
            try
            {
                int.TryParse(VRCXStorage.Instance.Get("VRCX_LocationX"), out LastLocationX);
                int.TryParse(VRCXStorage.Instance.Get("VRCX_LocationY"), out LastLocationY);
                int.TryParse(VRCXStorage.Instance.Get("VRCX_SizeWidth"), out LastSizeWidth);
                int.TryParse(VRCXStorage.Instance.Get("VRCX_SizeHeight"), out LastSizeHeight);
                var location = new Point(LastLocationX, LastLocationY);
                var size = new Size(LastSizeWidth, LastSizeHeight);
                var screen = Screen.FromPoint(location);
                if (screen.Bounds.Contains(location.X, location.Y))
                {
                    Location = location;
                }
                Size = new Size(1920, 1080);
                if (size.Width > 0 && size.Height > 0)
                {
                    Size = size;
                }
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }

            try
            {
                var state = WindowState;
                var startAsMinimized = VRCXStorage.Instance.Get("VRCX_StartAsMinimizedState") == "true";
                var closeToTray = VRCXStorage.Instance.Get("VRCX_CloseToTray") == "true";
                if (int.TryParse(VRCXStorage.Instance.Get("VRCX_WindowState"), out var value))
                {
                    state = (FormWindowState)value;
                }
                if (state == FormWindowState.Minimized)
                {
                    state = FormWindowState.Normal;
                }
                // Apply WindowState twice to maximize before minimize
                WindowState = state;
                LastWindowStateToRestore = state;

                if (StartupArgs.LaunchArguments.IsStartup && startAsMinimized)
                {
                    if (closeToTray)
                    {
                        BeginInvoke(Hide);
                        return;
                    }
                    state = FormWindowState.Minimized;
                    WindowState = state;
                }
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }

            Browser.Invalidate();
        }

        private void MainForm_Resize(object sender, System.EventArgs e)
        {
            if (WindowState != FormWindowState.Minimized)
                LastWindowStateToRestore = WindowState;

            ScheduleEnergySaving();

            if (WindowState != FormWindowState.Normal)
                return;

            LastSizeWidth = Size.Width;
            LastSizeHeight = Size.Height;

            _saveTimer?.Start();
        }

        private void SaveTimer_Tick(object sender, EventArgs e)
        {
            SaveWindowState();
            _saveTimer?.Stop();
        }

        private void MainForm_Move(object sender, System.EventArgs e)
        {
            if (WindowState != FormWindowState.Normal)
            {
                return;
            }
            LastLocationX = Location.X;
            LastLocationY = Location.Y;

            _saveTimer?.Start();
        }

        private void MainForm_FormClosing(object sender, FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing &&
                "true".Equals(VRCXStorage.Instance.Get("VRCX_CloseToTray")))
            {
                e.Cancel = true;
                Hide();
            }
        }

        private void SaveWindowState()
        {
            VRCXStorage.Instance.Set("VRCX_LocationX", LastLocationX.ToString());
            VRCXStorage.Instance.Set("VRCX_LocationY", LastLocationY.ToString());
            VRCXStorage.Instance.Set("VRCX_SizeWidth", LastSizeWidth.ToString());
            VRCXStorage.Instance.Set("VRCX_SizeHeight", LastSizeHeight.ToString());
            VRCXStorage.Instance.Set("VRCX_WindowState", ((int)LastWindowStateToRestore).ToString());
            VRCXStorage.Instance.Save();
        }

        private void MainForm_FormClosed(object sender, FormClosedEventArgs e)
        {
            SaveWindowState();
        }

        protected override void OnVisibleChanged(System.EventArgs e)
        {
            base.OnVisibleChanged(e);
            ScheduleEnergySaving();
        }

        /// <summary>
        /// Re-check whether the browser should stop painting, e.g. after the user flips the setting.
        /// </summary>
        public void SyncEnergySaving()
        {
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(SyncEnergySaving)); } catch (Exception ex) { logger.Error(ex); }
                return;
            }
            ScheduleEnergySaving();
        }

        private void ScheduleEnergySaving()
        {
            try
            {
                var hidden = IsWindowHidden();
                if (hidden == _energySavingActive)
                {
                    _energyTimer.Stop();
                    _energySavingScheduled = false;
                    return;
                }

                // coming back must be instant or the window opens showing a stale frame;
                // going to sleep can wait a moment
                if (!hidden)
                {
                    _energyTimer.Stop();
                    _energySavingScheduled = false;
                    ApplyEnergySaving(false);
                    return;
                }

                if (_energySavingScheduled)
                    return;

                _energySavingScheduled = true;
                _energyTimer.Start();
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }
        }

        private void EnergyTimer_Tick(object sender, EventArgs e)
        {
            _energyTimer.Stop();
            _energySavingScheduled = false;
            try
            {
                if (IsWindowHidden())
                    ApplyEnergySaving(true);
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }
        }

        private bool IsWindowHidden()
        {
            if (VRCXStorage.Instance.Get("VRCX_EnergySaving") == "false")
                return false;
            return WindowState == FormWindowState.Minimized || !Visible;
        }

        private void ApplyEnergySaving(bool enabled)
        {
            if (_energySavingActive == enabled)
                return;
            if (Browser == null || !Browser.IsBrowserInitialized)
                return;

            _energySavingActive = enabled;
            try
            {
                // stops Chromium compositing the page; the renderer and its timers keep running
                Browser.GetBrowserHost()?.WasHidden(enabled);
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }
            NotifyFrontend(enabled);
            logger.Info($"Energy saving: {(enabled ? "on" : "off")}");
        }

        private void NotifyFrontend(bool enabled)
        {
            if (Browser == null || !Browser.CanExecuteJavascriptInMainFrame)
                return;
            try
            {
                Browser.ExecuteScriptAsync(
                    $"window?.$pinia?.ui?.setEnergySaving?.({(enabled ? "true" : "false")});");
            }
            catch (Exception ex)
            {
                logger.Error(ex);
            }
        }

        private void TrayIcon_MouseClick(object sender, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                Focus_Window();
            }
        }

        private void TrayMenu_Open_Click(object sender, System.EventArgs e)
        {
            Focus_Window();
        }

        public void Focus_Window()
        {
            Show();
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = LastWindowStateToRestore;
            }
            // Focus();
            Activate();
        }

        private void TrayMenu_DevTools_Click(object sender, System.EventArgs e)
        {
            Instance.Browser.ShowDevTools();
        }

        private void TrayMenu_ForceCrash_Click(object sender, System.EventArgs e)
        {
            Instance.Browser.LoadUrl("chrome://crash");
        }

        private void TrayMenu_Quit_Click(object sender, System.EventArgs e)
        {
            SaveWindowState();
            Application.Exit();
        }

        public void SetTrayIconNotification(bool notify)
        {
            TrayIcon.Icon = notify ? _appIconNoty : _appIcon;
        }
    }
}
