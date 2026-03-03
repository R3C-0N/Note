using System;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Note.Core.Services;
using Note.Core.ViewModels;
using Windows.System;

namespace Note.App.Views;

public sealed partial class EditorPage : Page
{
    private EditorViewModel? vm;
    public EditorViewModel ViewModel => vm ??= App.Current.Services.GetService<EditorViewModel>()!;

    private IMarkdownService? ms;
    public IMarkdownService MarkdownService => ms ??= App.Current.Services.GetService<IMarkdownService>()!;
    private bool webViewInitialized;

    public EditorPage()
    {
        InitializeComponent();

        // Handle keyboard shortcuts
        KeyDown += EditorPage_KeyDown;
        ViewModel.PropertyChanged += ViewModel_PropertyChanged;

        // Initialize WebView
        InitializeWebViewAsync();
    }

    private async void InitializeWebViewAsync()
    {
        try
        {
            await MarkdownPreview.EnsureCoreWebView2Async();
            webViewInitialized = true;
            UpdatePreview();
        }
        catch
        {
            // WebView2 not available - fallback silently
        }
    }

    private void ViewModel_PropertyChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(ViewModel.Content) || e.PropertyName == nameof(ViewModel.IsRawMode))
        {
            if (!ViewModel.IsRawMode)
            {
                UpdatePreview();
            }
        }
    }

    private void UpdatePreview()
    {
        if (!webViewInitialized) return;

        var html = MarkdownService.ToHtml(ViewModel.Content);
        var fullHtml = WrapInHtmlDocument(html);
        MarkdownPreview.NavigateToString(fullHtml);
    }

    private static string WrapInHtmlDocument(string bodyContent)
    {
        return $@"<!DOCTYPE html>
<html>
<head>
    <meta charset=""utf-8"">
    <style>
        body {{
            font-family: 'Segoe UI', sans-serif;
            font-size: 14px;
            line-height: 1.6;
            color: #1a1a1a;
            padding: 0;
            margin: 0;
            background: transparent;
        }}
        @media (prefers-color-scheme: dark) {{
            body {{ color: #e0e0e0; }}
            a {{ color: #6bb3f0; }}
            code {{ background: #2d2d2d; }}
            pre {{ background: #2d2d2d; }}
            blockquote {{ border-color: #555; }}
        }}
        h1 {{ font-size: 2em; margin: 0.67em 0; }}
        h2 {{ font-size: 1.5em; margin: 0.75em 0; }}
        h3 {{ font-size: 1.17em; margin: 0.83em 0; }}
        code {{
            font-family: 'Cascadia Code', 'Consolas', monospace;
            background: #f5f5f5;
            padding: 2px 6px;
            border-radius: 4px;
        }}
        pre {{
            background: #f5f5f5;
            padding: 16px;
            border-radius: 8px;
            overflow-x: auto;
        }}
        pre code {{
            background: none;
            padding: 0;
        }}
        blockquote {{
            border-left: 4px solid #ddd;
            margin: 0;
            padding-left: 16px;
            color: #666;
        }}
        ul, ol {{
            padding-left: 24px;
        }}
        a {{
            color: #0066cc;
        }}
        img {{
            max-width: 100%;
        }}
        table {{
            border-collapse: collapse;
            width: 100%;
        }}
        th, td {{
            border: 1px solid #ddd;
            padding: 8px;
            text-align: left;
        }}
        th {{
            background: #f5f5f5;
        }}
    </style>
</head>
<body>{bodyContent}</body>
</html>";
    }

    public async Task LoadPageAsync(Guid pageId)
    {
        await ViewModel.LoadPageAsync(pageId);
        if (!ViewModel.IsRawMode)
        {
            UpdatePreview();
        }
    }

    private async void EditorPage_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        var ctrlState = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control);
        var isCtrlDown = ctrlState.HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);

        // Ctrl+S to save
        if (e.Key == VirtualKey.S && isCtrlDown)
        {
            await ViewModel.SaveAsync();
            e.Handled = true;
        }
        // Ctrl+E to toggle edit mode
        else if (e.Key == VirtualKey.E && isCtrlDown)
        {
            ViewModel.ToggleModeCommand.Execute(null);
            e.Handled = true;
        }
    }

    // Helper methods for visibility binding
    public Visibility GetPreviewVisibility(bool isRawMode) =>
        isRawMode ? Visibility.Collapsed : Visibility.Visible;

    public Visibility GetRawVisibility(bool isRawMode) =>
        isRawMode ? Visibility.Visible : Visibility.Collapsed;

    public string GetModeText(bool isRawMode) =>
        isRawMode ? "Editing" : "Viewing";
}
