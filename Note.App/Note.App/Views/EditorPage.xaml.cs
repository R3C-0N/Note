using System;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI;
using Microsoft.UI.Input;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Note.App.Services;
using Note.Core.ViewModels;
using Windows.System;
using Windows.UI.Core;

namespace Note.App.Views;

public sealed partial class EditorPage : Page
{
    private EditorViewModel? vm;
    public EditorViewModel ViewModel => vm ??= App.Current.Services.GetService<EditorViewModel>()!;

    private IMarkdownFormattingService? mfs;
    public IMarkdownFormattingService FormattingService => mfs ??= App.Current.Services.GetService<IMarkdownFormattingService>()!;

    private bool suppressTextChanged;
    private bool isLoadingContent;

    private const string CodeFontFamily = "Cascadia Code";
    private const string DefaultFontFamily = "Segoe UI";
    private const float DefaultFontSize = 14f;
    private const float H1FontSize = 28f;
    private const float H2FontSize = 21f;
    private const float H3FontSize = 16.4f;

    public EditorPage()
    {
        InitializeComponent();

        KeyDown += EditorPage_KeyDown;
        ViewModel.PropertyChanged += ViewModel_PropertyChanged;
    }

    private void ViewModel_PropertyChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(ViewModel.IsRawMode))
        {
            HandleModeChange();
        }
    }

    private void HandleModeChange()
    {
        suppressTextChanged = true;
        try
        {
            if (ViewModel.IsRawMode)
            {
                // Switch to raw mode - show plain markdown
                Editor.Document.SetText(TextSetOptions.None, ViewModel.Content);
            }
            else
            {
                // Switch to preview mode - apply formatting
                FormattingService.ApplyFormatting(ViewModel.Content, Editor);
            }
        }
        finally
        {
            suppressTextChanged = false;
        }
    }

    public async Task LoadPageAsync(Guid pageId)
    {
        isLoadingContent = true;
        suppressTextChanged = true;

        try
        {
            await ViewModel.LoadPageAsync(pageId);

            // Apply formatting or show raw based on current mode
            if (ViewModel.IsRawMode)
            {
                Editor.Document.SetText(TextSetOptions.None, ViewModel.Content);
            }
            else
            {
                FormattingService.ApplyFormatting(ViewModel.Content, Editor);
            }
        }
        finally
        {
            isLoadingContent = false;
            suppressTextChanged = false;
        }
    }

    private void Editor_TextChanged(object sender, RoutedEventArgs e)
    {
        if (suppressTextChanged || isLoadingContent) return;

        // Extract markdown from the editor
        if (ViewModel.IsRawMode)
        {
            Editor.Document.GetText(TextGetOptions.None, out string? text);
            ViewModel.Content = text?.TrimEnd('\r') ?? string.Empty;
        }
        else
        {
            string markdown = FormattingService.ExtractMarkdown(Editor);
            ViewModel.Content = markdown;
        }
    }

    private void FormatButton_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not AppBarButton button || button.Tag is not string format)
            return;

        ITextSelection? selection = Editor.Document.Selection;

        switch (format)
        {
            case "Bold":
                ApplyInlineFormat(selection, FormatType.Bold);
                break;
            case "Italic":
                ApplyInlineFormat(selection, FormatType.Italic);
                break;
            case "Strikethrough":
                ApplyInlineFormat(selection, FormatType.Strikethrough);
                break;
            case "Code":
                ApplyInlineFormat(selection, FormatType.Code);
                break;
            case "H1":
                ApplyHeaderFormat(selection, 1);
                break;
            case "H2":
                ApplyHeaderFormat(selection, 2);
                break;
            case "H3":
                ApplyHeaderFormat(selection, 3);
                break;
            case "BulletList":
                ApplyLinePrefix(selection, "\u2022 ", "- ");
                break;
            case "NumberedList":
                ApplyLinePrefix(selection, "1. ", "1. ");
                break;
            case "TaskList":
                ApplyLinePrefix(selection, "\u2610 ", "- [ ] ");
                break;
            case "Quote":
                ApplyLinePrefix(selection, "\u2502 ", "> ");
                break;
            case "Link":
                InsertLink(selection);
                break;
        }

        Editor.Focus(FocusState.Programmatic);
    }

    private enum FormatType
    {
        Bold,
        Italic,
        Strikethrough,
        Code
    }

    private void ApplyInlineFormat(ITextSelection selection, FormatType formatType)
    {
        if (selection.Length == 0)
        {
            // No selection - toggle format for new text at cursor
            ITextCharacterFormat? format = selection.CharacterFormat;

            switch (formatType)
            {
                case FormatType.Bold:
                    format.Bold = format.Bold == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                    break;
                case FormatType.Italic:
                    format.Italic = format.Italic == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                    break;
                case FormatType.Strikethrough:
                    format.Strikethrough = format.Strikethrough == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                    break;
                case FormatType.Code:
                    if (format.Name?.Contains("Cascadia") == true || format.Name?.Contains("Consolas") == true)
                    {
                        format.Name = DefaultFontFamily;
                        format.BackgroundColor = Colors.Transparent;
                    }
                    else
                    {
                        format.Name = CodeFontFamily;
                        format.BackgroundColor = Colors.LightGray;
                    }
                    break;
            }

            selection.CharacterFormat = format;
            return;
        }

        // Has selection - apply format to selection
        ITextCharacterFormat? selFormat = selection.CharacterFormat;

        switch (formatType)
        {
            case FormatType.Bold:
                selFormat.Bold = selFormat.Bold == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                break;
            case FormatType.Italic:
                selFormat.Italic = selFormat.Italic == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                break;
            case FormatType.Strikethrough:
                selFormat.Strikethrough = selFormat.Strikethrough == FormatEffect.On ? FormatEffect.Off : FormatEffect.On;
                break;
            case FormatType.Code:
                if (selFormat.Name?.Contains("Cascadia") == true || selFormat.Name?.Contains("Consolas") == true)
                {
                    selFormat.Name = DefaultFontFamily;
                    selFormat.BackgroundColor = Colors.Transparent;
                }
                else
                {
                    selFormat.Name = CodeFontFamily;
                    selFormat.BackgroundColor = Colors.LightGray;
                }
                break;
        }

        selection.CharacterFormat = selFormat;

        // If in raw mode, also update the underlying markdown
        if (ViewModel.IsRawMode)
        {
            selection.GetText(TextGetOptions.None, out string? selectedText);
            string? wrappedText = formatType switch
            {
                FormatType.Bold => $"**{selectedText}**",
                FormatType.Italic => $"_{selectedText}_",
                FormatType.Strikethrough => $"~~{selectedText}~~",
                FormatType.Code => $"`{selectedText}`",
                _ => selectedText
            };
            selection.SetText(TextSetOptions.None, wrappedText);
        }
    }

    private void ApplyHeaderFormat(ITextSelection selection, int level)
    {
        // Move to start of line
        selection.StartOf(TextRangeUnit.Paragraph, false);

        // Select the paragraph
        selection.EndOf(TextRangeUnit.Paragraph, true);
        selection.GetText(TextGetOptions.None, out string? lineText);

        float fontSize = level switch
        {
            1 => H1FontSize,
            2 => H2FontSize,
            3 => H3FontSize,
            _ => DefaultFontSize
        };

        ITextCharacterFormat? format = selection.CharacterFormat;
        format.Bold = FormatEffect.On;
        format.Size = fontSize;
        selection.CharacterFormat = format;

        // In raw mode, add markdown prefix
        if (ViewModel.IsRawMode)
        {
            string prefix = new string('#', level) + " ";
            string cleanLine = lineText?.TrimStart('#', ' ') ?? "";
            selection.SetText(TextSetOptions.None, prefix + cleanLine);
        }
    }

    private void ApplyLinePrefix(ITextSelection selection, string visualPrefix, string markdownPrefix)
    {
        // Move to start of line
        selection.StartOf(TextRangeUnit.Paragraph, false);
        int insertPos = selection.StartPosition;

        if (ViewModel.IsRawMode)
        {
            selection.SetText(TextSetOptions.None, markdownPrefix);
        }
        else
        {
            selection.SetText(TextSetOptions.None, visualPrefix);
        }

        // Move cursor after the prefix
        selection.SetRange(insertPos + visualPrefix.Length, insertPos + visualPrefix.Length);
    }

    private void InsertLink(ITextSelection selection)
    {
        if (selection.Length == 0)
        {
            // No selection - insert placeholder
            int insertPos = selection.StartPosition;
            selection.SetText(TextSetOptions.None, ViewModel.IsRawMode ? "[link text](url)" : "link text");

            if (!ViewModel.IsRawMode)
            {
                // Format as link
                ITextRange? range = Editor.Document.GetRange(insertPos, insertPos + 9);
                range.CharacterFormat.Underline = UnderlineType.Single;
                range.CharacterFormat.ForegroundColor = Colors.Blue;
                range.Link = "\"url\"";
            }
        }
        else
        {
            // Has selection - wrap it
            selection.GetText(TextGetOptions.None, out string? selectedText);

            if (ViewModel.IsRawMode)
            {
                selection.SetText(TextSetOptions.None, $"[{selectedText}](url)");
            }
            else
            {
                // Apply link formatting
                selection.CharacterFormat.Underline = UnderlineType.Single;
                selection.CharacterFormat.ForegroundColor = Colors.Blue;
                selection.Link = "\"url\"";
            }
        }
    }

    private async void EditorPage_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        CoreVirtualKeyStates ctrlState = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control);
        bool isCtrlDown = ctrlState.HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);

        if (!isCtrlDown) return;

        ITextSelection? selection = Editor.Document.Selection;

        switch (e.Key)
        {
            case VirtualKey.S:
                await ViewModel.SaveAsync();
                e.Handled = true;
                break;
            case VirtualKey.E:
                ViewModel.ToggleModeCommand.Execute(null);
                e.Handled = true;
                break;
            case VirtualKey.B:
                ApplyInlineFormat(selection, FormatType.Bold);
                e.Handled = true;
                break;
            case VirtualKey.I:
                ApplyInlineFormat(selection, FormatType.Italic);
                e.Handled = true;
                break;
            case VirtualKey.K:
                InsertLink(selection);
                e.Handled = true;
                break;
        }
    }

    public string GetModeText(bool isRawMode) =>
        isRawMode ? "Editing" : "Viewing";
}
