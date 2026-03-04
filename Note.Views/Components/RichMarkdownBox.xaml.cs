using System;
using System.Diagnostics;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;

namespace Note.Views.Components;

public sealed partial class RichMarkdownBox : UserControl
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

            string html = BuildEditorHtml();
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
        if (EditorWebView.CoreWebView2 != null)
        {
            EditorWebView.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
        }
        EditorWebView.NavigationCompleted -= OnNavigationCompleted;

        _isWebViewReady = false;
        _isInitializing = false;
    }

    private void OnNavigationCompleted(WebView2 sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (!args.IsSuccess)
        {
            _isInitializing = false;
            LoadingIndicator.IsActive = false;
        }
    }

    private void OnWebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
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
        // Options are applied at initialization time via BuildEditorHtml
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
        _isWebViewReady = true;
        _isInitializing = false;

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

    private string BuildEditorHtml()
    {
        RichMarkdownBoxOptions options = Options ?? new RichMarkdownBoxOptions();
        string toolbarItems = BuildToolbarItems(options);
        string initialMode = IsRawMode ? "markdown" : "wysiwyg";
        string initialMarkdown = JsonSerializer.Serialize(Markdown ?? string.Empty);

        return $@"<!DOCTYPE html>
<html>
<head>
    <meta charset=""utf-8"">
    <meta name=""viewport"" content=""width=device-width, initial-scale=1"">
    <link rel=""stylesheet"" href=""https://uicdn.toast.com/editor/latest/toastui-editor.min.css"" />
    <style>
        * {{
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }}
        html, body {{
            height: 100%;
            overflow: hidden;
        }}
        #editor {{
            height: 100%;
        }}
        .toastui-editor-defaultUI {{
            height: 100% !important;
        }}
        .toastui-editor-defaultUI-toolbar {{
            display: {(options.ShowToolbar ? "block" : "none")};
        }}
    </style>
</head>
<body>
    <div id=""editor""></div>
    <script src=""https://uicdn.toast.com/editor/latest/toastui-editor-all.min.js""></script>
    <script>
        let editor;
        let isReady = false;

        function initEditor() {{
            try {{
                editor = new toastui.Editor({{
                    el: document.querySelector('#editor'),
                    height: '100%',
                    initialEditType: '{initialMode}',
                    initialValue: {initialMarkdown},
                    previewStyle: 'tab',
                    usageStatistics: false,
                    toolbarItems: {toolbarItems},
                    placeholder: {JsonSerializer.Serialize(options.PlaceholderText)}
                }});

                editor.on('change', () => {{
                    if (isReady) {{
                        window.chrome.webview.postMessage(JSON.stringify({{
                            type: 'contentChanged',
                            markdown: editor.getMarkdown()
                        }}));
                    }}
                }});

                window.setMarkdown = (md) => {{
                    if (editor) {{
                        editor.setMarkdown(md, false);
                    }}
                }};

                window.setMode = (isRaw) => {{
                    if (editor) {{
                        editor.changeMode(isRaw ? 'markdown' : 'wysiwyg');
                    }}
                }};

                window.applyFormat = (type) => {{
                    if (!editor) return;
                    switch (type) {{
                        case 'Bold':
                            editor.exec('bold');
                            break;
                        case 'Italic':
                            editor.exec('italic');
                            break;
                        case 'Strikethrough':
                            editor.exec('strike');
                            break;
                        case 'Code':
                            editor.exec('code');
                            break;
                        case 'Link':
                            editor.exec('addLink', {{ linkUrl: 'url', linkText: 'link text' }});
                            break;
                        case 'H1':
                            editor.exec('heading', {{ level: 1 }});
                            break;
                        case 'H2':
                            editor.exec('heading', {{ level: 2 }});
                            break;
                        case 'H3':
                            editor.exec('heading', {{ level: 3 }});
                            break;
                        case 'BulletList':
                            editor.exec('bulletList');
                            break;
                        case 'NumberedList':
                            editor.exec('orderedList');
                            break;
                        case 'TaskList':
                            editor.exec('taskList');
                            break;
                        case 'Quote':
                            editor.exec('blockQuote');
                            break;
                    }}
                }};

                isReady = true;
                window.chrome.webview.postMessage(JSON.stringify({{ type: 'ready' }}));
            }} catch (e) {{
                console.error('Editor initialization failed:', e);
            }}
        }}

        // Wait for DOM and script to be ready
        if (typeof toastui !== 'undefined') {{
            initEditor();
        }} else {{
            window.addEventListener('load', initEditor);
        }}
    </script>
</body>
</html>";
    }

    private static string BuildToolbarItems(RichMarkdownBoxOptions options)
    {
        var groups = new System.Collections.Generic.List<string>();

        // Inline formatting group
        var inlineItems = new System.Collections.Generic.List<string>();
        if (options.ShowBold) inlineItems.Add("'bold'");
        if (options.ShowItalic) inlineItems.Add("'italic'");
        if (options.ShowStrikethrough) inlineItems.Add("'strike'");
        if (options.ShowCode) inlineItems.Add("'code'");
        if (inlineItems.Count > 0)
            groups.Add($"[{string.Join(", ", inlineItems)}]");

        // Header group
        var headerItems = new System.Collections.Generic.List<string>();
        if (options.ShowH1 || options.ShowH2 || options.ShowH3)
            headerItems.Add("'heading'");
        if (headerItems.Count > 0)
            groups.Add($"[{string.Join(", ", headerItems)}]");

        // List group
        var listItems = new System.Collections.Generic.List<string>();
        if (options.ShowBulletList) listItems.Add("'ul'");
        if (options.ShowNumberedList) listItems.Add("'ol'");
        if (options.ShowTaskList) listItems.Add("'task'");
        if (listItems.Count > 0)
            groups.Add($"[{string.Join(", ", listItems)}]");

        // Other group
        var otherItems = new System.Collections.Generic.List<string>();
        if (options.ShowLink) otherItems.Add("'link'");
        if (options.ShowQuote) otherItems.Add("'quote'");
        if (otherItems.Count > 0)
            groups.Add($"[{string.Join(", ", otherItems)}]");

        return $"[{string.Join(", ", groups)}]";
    }

    #endregion
}
