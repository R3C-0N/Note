using System;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.Views.Services;

namespace Note.Views.Components;

public sealed partial class RichMarkdownBox : UserControl
{
    private readonly MarkdownFormattingService _formattingService = new();
    private bool _isUpdating;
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
        UpdateToolbarVisibility();
    }

    #region Public Methods

    public void ApplyFormat(string formatType)
    {
        ApplyFormatToSelection(formatType);
    }

    public void SetFocus()
    {
        Editor.Focus(FocusState.Programmatic);
    }

    #endregion

    #region Event Handlers

    private void OnTextChanged(object sender, RoutedEventArgs e)
    {
        if (_isUpdating)
            return;

        string markdown = ExtractMarkdownFromEditor();

        // Only fire event if markdown actually changed
        if (markdown != _lastMarkdown)
        {
            _lastMarkdown = markdown;

            // Update the dependency property without triggering re-apply
            _isUpdating = true;
            Markdown = markdown;
            _isUpdating = false;

            ContentChanged?.Invoke(this, new MarkdownContentChangedEventArgs(markdown));
        }
    }

    private void OnFormatButtonClick(object sender, RoutedEventArgs e)
    {
        if (sender is AppBarButton button && button.Tag is string formatType)
        {
            ApplyFormatToSelection(formatType);
        }
    }

    private static void OnOptionsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is RichMarkdownBox box)
        {
            box.UpdateToolbarVisibility();
            box.UpdateEditorSettings();
        }
    }

    private static void OnMarkdownChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is RichMarkdownBox box && !box._isUpdating)
        {
            box.ApplyMarkdownToEditor();
        }
    }

    private static void OnIsRawModeChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is RichMarkdownBox box)
        {
            box.HandleModeChange();
        }
    }

    #endregion

    #region Private Methods

    private void UpdateToolbarVisibility()
    {
        RichMarkdownBoxOptions options = Options ?? new RichMarkdownBoxOptions();

        // Main toolbar visibility
        Toolbar.Visibility = options.ShowToolbar ? Visibility.Visible : Visibility.Collapsed;

        if (!options.ShowToolbar)
            return;

        // Inline formatting buttons
        BoldButton.Visibility = options.ShowBold ? Visibility.Visible : Visibility.Collapsed;
        ItalicButton.Visibility = options.ShowItalic ? Visibility.Visible : Visibility.Collapsed;
        StrikethroughButton.Visibility = options.ShowStrikethrough ? Visibility.Visible : Visibility.Collapsed;
        CodeButton.Visibility = options.ShowCode ? Visibility.Visible : Visibility.Collapsed;

        // Inline separator - show if any inline buttons are visible
        bool showInlineSeparator = options.ShowBold || options.ShowItalic ||
                                   options.ShowStrikethrough || options.ShowCode;
        InlineSeparator.Visibility = showInlineSeparator ? Visibility.Visible : Visibility.Collapsed;

        // Header buttons
        H1Button.Visibility = options.ShowH1 ? Visibility.Visible : Visibility.Collapsed;
        H2Button.Visibility = options.ShowH2 ? Visibility.Visible : Visibility.Collapsed;
        H3Button.Visibility = options.ShowH3 ? Visibility.Visible : Visibility.Collapsed;

        // Header separator - show if any header buttons are visible
        bool showHeaderSeparator = options.ShowH1 || options.ShowH2 || options.ShowH3;
        HeaderSeparator.Visibility = showHeaderSeparator ? Visibility.Visible : Visibility.Collapsed;

        // List buttons
        BulletListButton.Visibility = options.ShowBulletList ? Visibility.Visible : Visibility.Collapsed;
        NumberedListButton.Visibility = options.ShowNumberedList ? Visibility.Visible : Visibility.Collapsed;
        TaskListButton.Visibility = options.ShowTaskList ? Visibility.Visible : Visibility.Collapsed;

        // List separator - show if any list buttons are visible
        bool showListSeparator = options.ShowBulletList || options.ShowNumberedList || options.ShowTaskList;
        ListSeparator.Visibility = showListSeparator ? Visibility.Visible : Visibility.Collapsed;

        // Other buttons
        LinkButton.Visibility = options.ShowLink ? Visibility.Visible : Visibility.Collapsed;
        QuoteButton.Visibility = options.ShowQuote ? Visibility.Visible : Visibility.Collapsed;
    }

    private void UpdateEditorSettings()
    {
        RichMarkdownBoxOptions options = Options ?? new RichMarkdownBoxOptions();

        Editor.IsSpellCheckEnabled = options.IsSpellCheckEnabled;
        Editor.PlaceholderText = options.PlaceholderText;
    }

    private void HandleModeChange()
    {
        _isUpdating = true;
        try
        {
            // Update toolbar visibility
            Toolbar.Visibility = IsRawMode ? Visibility.Collapsed : Visibility.Visible;

            string markdown = Markdown ?? string.Empty;
            if (IsRawMode)
            {
                // Show plain markdown text
                Editor.Document.SetText(TextSetOptions.None, markdown);
            }
            else
            {
                // Apply rich text formatting
                _formattingService.ApplyFormatting(markdown, Editor);
            }
        }
        finally
        {
            _isUpdating = false;
        }
    }

    private void ApplyMarkdownToEditor()
    {
        _isUpdating = true;
        try
        {
            string markdown = Markdown ?? string.Empty;
            _lastMarkdown = markdown;

            if (IsRawMode)
            {
                // Show plain markdown text
                Editor.Document.SetText(TextSetOptions.None, markdown);
            }
            else
            {
                // Apply rich text formatting
                _formattingService.ApplyFormatting(markdown, Editor);
            }
        }
        finally
        {
            _isUpdating = false;
        }
    }

    private string ExtractMarkdownFromEditor()
    {
        if (IsRawMode)
        {
            // In raw mode, just get the plain text
            Editor.Document.GetText(TextGetOptions.None, out string? text);
            return text?.TrimEnd('\r') ?? string.Empty;
        }

        return _formattingService.ExtractMarkdown(Editor);
    }

    private void ApplyFormatToSelection(string formatType)
    {
        RichEditTextDocument? document = Editor.Document;
        ITextSelection? selection = document.Selection;

        // Get selected text
        selection.GetText(TextGetOptions.None, out string? selectedText);

        switch (formatType)
        {
            case "Bold":
                ToggleInlineFormat(selection, "**", "**");
                break;
            case "Italic":
                ToggleInlineFormat(selection, "_", "_");
                break;
            case "Strikethrough":
                ToggleInlineFormat(selection, "~~", "~~");
                break;
            case "Code":
                ToggleInlineFormat(selection, "`", "`");
                break;
            case "Link":
                if (string.IsNullOrEmpty(selectedText))
                {
                    selection.SetText(TextSetOptions.None, "[link text](url)");
                }
                else
                {
                    selection.SetText(TextSetOptions.None, $"[{selectedText}](url)");
                }
                RefreshFromMarkdown();
                break;
            case "H1":
                ApplyLinePrefix(selection, "# ");
                break;
            case "H2":
                ApplyLinePrefix(selection, "## ");
                break;
            case "H3":
                ApplyLinePrefix(selection, "### ");
                break;
            case "BulletList":
                ApplyLinePrefix(selection, "- ");
                break;
            case "NumberedList":
                ApplyLinePrefix(selection, "1. ");
                break;
            case "TaskList":
                ApplyLinePrefix(selection, "- [ ] ");
                break;
            case "Quote":
                ApplyLinePrefix(selection, "> ");
                break;
        }

        Editor.Focus(FocusState.Programmatic);
    }

    private void ToggleInlineFormat(ITextSelection selection, string prefix, string suffix)
    {
        selection.GetText(TextGetOptions.None, out string? selectedText);

        if (string.IsNullOrEmpty(selectedText))
        {
            // No selection - insert format markers and place cursor between them
            int startPos = selection.StartPosition;
            selection.SetText(TextSetOptions.None, prefix + suffix);
            selection.SetRange(startPos + prefix.Length, startPos + prefix.Length);
        }
        else
        {
            // Wrap selection with format markers
            selection.SetText(TextSetOptions.None, prefix + selectedText + suffix);
        }

        RefreshFromMarkdown();
    }

    private void ApplyLinePrefix(ITextSelection selection, string prefix)
    {
        // Get full document text
        RichEditTextDocument? document = Editor.Document;
        document.GetText(TextGetOptions.None, out string? fullText);

        // Find start of current line
        int startPos = selection.StartPosition;
        int lineStart = fullText.LastIndexOf('\r', Math.Max(0, startPos - 1));
        lineStart = lineStart < 0 ? 0 : lineStart + 1;

        // Find end of current line
        int lineEnd = fullText.IndexOf('\r', startPos);
        if (lineEnd < 0) lineEnd = fullText.Length;

        // Get the current line
        ITextRange? lineRange = document.GetRange(lineStart, lineEnd);
        lineRange.GetText(TextGetOptions.None, out string? lineText);

        // Check if line already has a block prefix and remove it
        string newLineText = RemoveExistingBlockPrefix(lineText);

        // Add the new prefix
        newLineText = prefix + newLineText;

        // Replace the line
        lineRange.SetText(TextSetOptions.None, newLineText);

        RefreshFromMarkdown();
    }

    private string RemoveExistingBlockPrefix(string line)
    {
        // Remove existing markdown block prefixes
        if (line.StartsWith("### ")) return line[4..];
        if (line.StartsWith("## ")) return line[3..];
        if (line.StartsWith("# ")) return line[2..];
        if (line.StartsWith("> ")) return line[2..];
        if (line.StartsWith("- [ ] ")) return line[6..];
        if (line.StartsWith("- [x] ")) return line[6..];
        if (line.StartsWith("- [X] ")) return line[6..];
        if (line.StartsWith("- ")) return line[2..];

        // Check for numbered list (e.g., "1. ")
        int i = 0;
        while (i < line.Length && char.IsDigit(line[i])) i++;
        if (i > 0 && i + 1 < line.Length && line[i] == '.' && line[i + 1] == ' ')
        {
            return line[(i + 2)..];
        }

        // Also handle visual representations
        if (line.StartsWith("\u2022 ")) return line[2..]; // bullet
        if (line.StartsWith("\u2610 ")) return line[2..]; // unchecked checkbox
        if (line.StartsWith("\u2611 ")) return line[2..]; // checked checkbox
        if (line.StartsWith("\u2502 ")) return line[2..]; // blockquote bar

        return line;
    }

    private void RefreshFromMarkdown()
    {
        // Extract current markdown and re-apply to get proper formatting
        string markdown = ExtractMarkdownFromEditor();
        _lastMarkdown = markdown;

        _isUpdating = true;
        Markdown = markdown;
        _formattingService.ApplyFormatting(markdown, Editor);
        _isUpdating = false;

        ContentChanged?.Invoke(this, new MarkdownContentChangedEventArgs(markdown));
    }

    #endregion
}
