using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;

namespace Note.Views.Components;

public sealed partial class RichMarkdownBox : UserControl, IDisposable
{
    private bool _isInitializing;
    private bool _isWebViewReady;
    private bool _isUpdatingFromJs;
    private string? _pendingMarkdown;
    private bool? _pendingRawMode;
    private string _lastMarkdown = string.Empty;

    #region Dependency Properties

    public static readonly DependencyProperty OptionsProperty =
        DependencyProperty.Register(
            nameof(Options),
            typeof(RichMarkdownBoxOptions),
            typeof(RichMarkdownBox),
            new PropertyMetadata(null, OnOptionsChanged));

    public static readonly DependencyProperty MarkdownProperty =
        DependencyProperty.Register(
            nameof(Markdown),
            typeof(string),
            typeof(RichMarkdownBox),
            new PropertyMetadata(string.Empty, OnMarkdownChanged));

    public static readonly DependencyProperty IsRawModeProperty =
        DependencyProperty.Register(
            nameof(IsRawMode),
            typeof(bool),
            typeof(RichMarkdownBox),
            new PropertyMetadata(false, OnIsRawModeChanged));

    public RichMarkdownBoxOptions Options
    {
        get => (RichMarkdownBoxOptions)GetValue(OptionsProperty);
        set => SetValue(OptionsProperty, value);
    }

    public string Markdown
    {
        get => (string)GetValue(MarkdownProperty);
        set => SetValue(MarkdownProperty, value);
    }

    public bool IsRawMode
    {
        get => (bool)GetValue(IsRawModeProperty);
        set => SetValue(IsRawModeProperty, value);
    }

    #endregion

    #region Events

    public event EventHandler<MarkdownContentChangedEventArgs>? ContentChanged;

    #endregion

    public RichMarkdownBox()
    {
        InitializeComponent();
        Options = new RichMarkdownBoxOptions();
        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
        ActualThemeChanged += OnActualThemeChanged;
    }

    #region Public Methods

    public async void ApplyFormat(string formatType)
    {
        if (!_isWebViewReady)
            return;

        try
        {
            string escapedFormat = JsonSerializer.Serialize(formatType);
            await EditorWebView.ExecuteScriptAsync($"window.applyFormat({escapedFormat})");
        }
        catch
        {
            // Ignore errors if WebView is not ready
        }
    }

    public void SetFocus()
    {
        EditorWebView.Focus(FocusState.Programmatic);
        if (_isWebViewReady)
        {
            _ = EditorWebView.ExecuteScriptAsync("editor.focus()");
        }
    }

    #endregion

    #region Event Handlers

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        if (_isInitializing || _isWebViewReady)
            return;

        _isInitializing = true;

        try
        {
            await EditorWebView.EnsureCoreWebView2Async();

            if (EditorWebView.CoreWebView2 == null)
                return;

            EditorWebView.CoreWebView2.WebMessageReceived += OnWebMessageReceived;
            EditorWebView.NavigationCompleted += OnNavigationCompleted;

            string html = await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "Assets", "editor.html"));
            EditorWebView.NavigateToString(html);
        }
        catch (Exception)
        {
            _isInitializing = false;
            LoadingIndicator.IsActive = true;
        }
    }

    private void OnUnloaded(object sender, RoutedEventArgs e)
    {
        _isWebViewReady = false;
        _isInitializing = false;

        try
        {
            if (EditorWebView.CoreWebView2 != null)
                EditorWebView.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
            EditorWebView.NavigationCompleted -= OnNavigationCompleted;
        }
        catch { }
    }

    private async void OnActualThemeChanged(FrameworkElement sender, object args)
    {
        if (_isWebViewReady)
            await PushThemeAsync();
    }

    private async void OnNavigationCompleted(WebView2 sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (!IsLoaded || !_isInitializing)
            return;

        if (!args.IsSuccess)
        {
            _isInitializing = false;
            LoadingIndicator.IsActive = false;
            return;
        }

        RichMarkdownBoxOptions options = Options ?? new RichMarkdownBoxOptions();
        var config = new
        {
            initialMode = IsRawMode ? "markdown" : "wysiwyg",
            initialMarkdown = Markdown ?? string.Empty,
            toolbarItems = BuildToolbarItems(options),
            showToolbar = options.ShowToolbar,
            placeholder = options.PlaceholderText,
            spellCheckEnabled = options.IsSpellCheckEnabled,
            spellCheckLanguage = options.SpellCheckLanguage
        };
        string configJson = JsonSerializer.Serialize(config);
        try
        {
            await EditorWebView.ExecuteScriptAsync($"window.initEditor({configJson})");
        }
        catch { }
    }

    private void OnWebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (!IsLoaded)
            return;

        try
        {
            string message = args.WebMessageAsJson;
            using JsonDocument doc = JsonDocument.Parse(message);
            JsonElement root = doc.RootElement;

            if(!root.TryGetProperty("type", out var typeElement))
                throw new FormatException("Message missing 'type' property");

            string type = typeElement.GetString() ?? string.Empty;

            switch (type)
            {
                case "ready":
                    _ = HandleEditorReadyAsync();
                    break;
                case "contentChanged":
                    string markdown = root.GetProperty("markdown").GetString() ?? string.Empty;
                    HandleContentChanged(markdown);
                    break;
            }
        }
        catch(Exception ex)
        {
            Trace.WriteLine(ex, "Received invalid message from WebView");
        }
    }

    private static void OnOptionsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        // Options are applied at initialization time via window.initEditor(config)
        // Runtime changes would require re-initializing the editor
    }

    private static void OnMarkdownChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is RichMarkdownBox box && !box._isUpdatingFromJs)
        {
            _ = box.SetMarkdownInEditorAsync();
        }
    }

    private static void OnIsRawModeChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is RichMarkdownBox box)
        {
            _ = box.SetModeInEditorAsync();
        }
    }

    #endregion

    #region Private Methods

    private async Task HandleEditorReadyAsync()
    {
        if (!IsLoaded)
            return;

        _isWebViewReady = true;
        _isInitializing = false;

        // Push current theme before showing editor
        await PushThemeAsync();

        // Hide loading indicator and show editor
        LoadingIndicator.IsActive = false;
        EditorWebView.Visibility = Visibility.Visible;

        // Apply pending markdown if any
        if (_pendingMarkdown != null)
        {
            try
            {
                string escapedMarkdown = JsonSerializer.Serialize(_pendingMarkdown);
                await EditorWebView.ExecuteScriptAsync($"window.setMarkdown({escapedMarkdown})");
                _lastMarkdown = _pendingMarkdown;
            }
            catch
            {
                // Ignore errors
            }
            _pendingMarkdown = null;
        }

        // Apply pending raw mode if any
        if (_pendingRawMode.HasValue)
        {
            try
            {
                string mode = _pendingRawMode.Value ? "true" : "false";
                await EditorWebView.ExecuteScriptAsync($"window.setMode({mode})");
            }
            catch
            {
                // Ignore errors
            }
            _pendingRawMode = null;
        }
    }

    private void HandleContentChanged(string markdown)
    {
        if (markdown == _lastMarkdown)
            return;

        _lastMarkdown = markdown;
        _isUpdatingFromJs = true;
        Markdown = markdown;
        _isUpdatingFromJs = false;

        ContentChanged?.Invoke(this, new MarkdownContentChangedEventArgs(markdown));
    }

    private async Task SetMarkdownInEditorAsync()
    {
        string markdown = Markdown ?? string.Empty;

        if (!_isWebViewReady)
        {
            _pendingMarkdown = markdown;
            return;
        }

        if (markdown == _lastMarkdown)
            return;

        _lastMarkdown = markdown;

        try
        {
            string escapedMarkdown = JsonSerializer.Serialize(markdown);
            await EditorWebView.ExecuteScriptAsync($"window.setMarkdown({escapedMarkdown})");
        }
        catch
        {
            // Ignore errors if WebView is not ready
        }
    }

    private async Task SetModeInEditorAsync()
    {
        bool isRaw = IsRawMode;

        if (!_isWebViewReady)
        {
            _pendingRawMode = isRaw;
            return;
        }

        try
        {
            string mode = isRaw ? "true" : "false";
            await EditorWebView.ExecuteScriptAsync($"window.setMode({mode})");
        }
        catch
        {
            // Ignore errors if WebView is not ready
        }
    }

    private async Task PushThemeAsync()
    {
        bool isDark = ActualTheme == ElementTheme.Dark;
        string arg = isDark ? "true" : "false";
        try
        {
            await EditorWebView.ExecuteScriptAsync($"window.setTheme({arg})");
        }
        catch { }
    }

    public async void SetSpellCheck(bool enabled, string lang)
    {
        if (!_isWebViewReady) return; // initial state already comes from the init config
        string enabledArg = enabled ? "true" : "false";
        string langArg = JsonSerializer.Serialize(lang);
        try
        {
            await EditorWebView.ExecuteScriptAsync($"window.setSpellCheck({enabledArg}, {langArg})");
        }
        catch { }
    }

    private static List<List<string>> BuildToolbarItems(RichMarkdownBoxOptions options)
    {
        var groups = new List<List<string>>();

        // Inline formatting group
        var inlineItems = new List<string>();
        if (options.ShowBold) inlineItems.Add("bold");
        if (options.ShowItalic) inlineItems.Add("italic");
        if (options.ShowStrikethrough) inlineItems.Add("strike");
        if (options.ShowCode) inlineItems.Add("code");
        if (inlineItems.Count > 0) groups.Add(inlineItems);

        // Header group
        var headerItems = new List<string>();
        if (options.ShowH1 || options.ShowH2 || options.ShowH3) headerItems.Add("heading");
        if (headerItems.Count > 0) groups.Add(headerItems);

        // List group
        var listItems = new List<string>();
        if (options.ShowBulletList) listItems.Add("ul");
        if (options.ShowNumberedList) listItems.Add("ol");
        if (options.ShowTaskList) listItems.Add("task");
        if (listItems.Count > 0) groups.Add(listItems);

        // Other group
        var otherItems = new List<string>();
        if (options.ShowLink) otherItems.Add("link");
        if (options.ShowQuote) otherItems.Add("quote");
        if (otherItems.Count > 0) groups.Add(otherItems);

        return groups;
    }

    #endregion

    public void Dispose()
    {
        EditorWebView.Dispatcher.StopProcessEvents();
        EditorWebView.Close();
    }
}
