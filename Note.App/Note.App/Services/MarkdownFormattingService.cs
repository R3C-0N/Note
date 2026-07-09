using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml.Controls;

namespace Note.App.Services;

public partial class MarkdownFormattingService : IMarkdownFormattingService
{
    private const string CodeFontFamily = "Cascadia Code, Consolas, monospace";
    private const string DefaultFontFamily = "Segoe UI";
    private const float DefaultFontSize = 14f;
    private const float H1FontSize = 28f;
    private const float H2FontSize = 21f;
    private const float H3FontSize = 16.4f;

    public void ApplyFormatting(string markdown, RichEditBox editor)
    {
        if (editor?.Document == null) return;

        RichEditTextDocument? document = editor.Document;
        document.SetText(TextSetOptions.None, "");

        if (string.IsNullOrEmpty(markdown))
            return;

        string[] lines = markdown.Split('\n');
        ITextRange? selection = document.GetRange(0, 0);

        for (int i = 0; i < lines.Length; i++)
        {
            string line = lines[i];
            bool isLastLine = i == lines.Length - 1;

            ProcessLine(document, selection, line, isLastLine);
        }
    }

    private void ProcessLine(RichEditTextDocument document, ITextRange selection, string line, bool isLastLine)
    {
        string lineContent = line;
        string suffix = isLastLine ? "" : "\r";

        // Check for headers
        if (line.StartsWith("### "))
        {
            lineContent = line[4..];
            AppendFormattedLine(selection, lineContent, suffix, H3FontSize, bold: true);
            return;
        }
        if (line.StartsWith("## "))
        {
            lineContent = line[3..];
            AppendFormattedLine(selection, lineContent, suffix, H2FontSize, bold: true);
            return;
        }
        if (line.StartsWith("# "))
        {
            lineContent = line[2..];
            AppendFormattedLine(selection, lineContent, suffix, H1FontSize, bold: true);
            return;
        }

        // Check for blockquote
        if (line.StartsWith("> "))
        {
            lineContent = line[2..];
            AppendBlockquote(selection, lineContent, suffix);
            return;
        }

        // Check for task list
        if (line.StartsWith("- [ ] ") || line.StartsWith("- [x] ") || line.StartsWith("- [X] "))
        {
            bool isChecked = line.StartsWith("- [x] ") || line.StartsWith("- [X] ");
            lineContent = line[6..];
            AppendTaskListItem(selection, lineContent, isChecked, suffix);
            return;
        }

        // Check for bullet list
        if (line.StartsWith("- "))
        {
            lineContent = line[2..];
            AppendBulletListItem(selection, lineContent, suffix);
            return;
        }

        // Check for numbered list
        Match numberedMatch = NumberedListRegex().Match(line);
        if (numberedMatch.Success)
        {
            string number = numberedMatch.Groups[1].Value;
            lineContent = line[(numberedMatch.Length)..];
            AppendNumberedListItem(selection, number, lineContent, suffix);
            return;
        }

        // Regular line with inline formatting
        AppendLineWithInlineFormatting(selection, lineContent + suffix);
    }

    private void AppendFormattedLine(ITextRange selection, string text, string suffix, float fontSize, bool bold = false, bool italic = false)
    {
        int startPos = selection.EndPosition;
        selection.EndOf(TextRangeUnit.Story, false);

        // Process inline formatting within the line
        AppendLineWithInlineFormatting(selection, text + suffix);

        // Apply line-level formatting
        ITextRange? lineRange = selection.GetClone();
        lineRange.SetRange(startPos, selection.EndPosition);
        lineRange.CharacterFormat.Size = fontSize;
        if (bold)
            lineRange.CharacterFormat.Bold = FormatEffect.On;
        if (italic)
            lineRange.CharacterFormat.Italic = FormatEffect.On;
    }

    private void AppendBlockquote(ITextRange selection, string text, string suffix)
    {
        int startPos = selection.EndPosition;
        selection.EndOf(TextRangeUnit.Story, false);

        // Add indent marker
        selection.SetText(TextSetOptions.None, "\u2502 ");
        ITextRange? markerRange = selection.GetClone();
        markerRange.SetRange(startPos, startPos + 2);
        markerRange.CharacterFormat.ForegroundColor = Colors.Gray;

        // Process inline formatting within the quoted text
        AppendLineWithInlineFormatting(selection, text + suffix);

        // Apply italic to the quote content
        ITextRange? contentRange = selection.GetClone();
        contentRange.SetRange(startPos + 2, selection.EndPosition);
        contentRange.CharacterFormat.Italic = FormatEffect.On;
    }

    private void AppendTaskListItem(ITextRange selection, string text, bool isChecked, string suffix)
    {
        selection.EndOf(TextRangeUnit.Story, false);

        string checkbox = isChecked ? "\u2611 " : "\u2610 ";
        int startPos = selection.EndPosition;
        selection.SetText(TextSetOptions.None, checkbox);

        AppendLineWithInlineFormatting(selection, text + suffix);

        if (isChecked)
        {
            ITextRange? textRange = selection.GetClone();
            textRange.SetRange(startPos + 2, selection.EndPosition);
            textRange.CharacterFormat.Strikethrough = FormatEffect.On;
            textRange.CharacterFormat.ForegroundColor = Colors.Gray;
        }
    }

    private void AppendBulletListItem(ITextRange selection, string text, string suffix)
    {
        selection.EndOf(TextRangeUnit.Story, false);
        selection.SetText(TextSetOptions.None, "\u2022 ");
        AppendLineWithInlineFormatting(selection, text + suffix);
    }

    private void AppendNumberedListItem(ITextRange selection, string number, string text, string suffix)
    {
        selection.EndOf(TextRangeUnit.Story, false);
        selection.SetText(TextSetOptions.None, number + ". ");
        AppendLineWithInlineFormatting(selection, text + suffix);
    }

    private void AppendLineWithInlineFormatting(ITextRange selection, string text)
    {
        List<FormattedSegment> segments = ParseInlineFormatting(text);

        foreach (FormattedSegment segment in segments)
        {
            selection.EndOf(TextRangeUnit.Story, false);

            // Reset selection's CharacterFormat BEFORE inserting text
            // This prevents formatting from previous segments from bleeding through
            selection.CharacterFormat.Bold = FormatEffect.Off;
            selection.CharacterFormat.Italic = FormatEffect.Off;
            selection.CharacterFormat.Strikethrough = FormatEffect.Off;
            selection.CharacterFormat.Underline = UnderlineType.None;
            selection.CharacterFormat.Size = DefaultFontSize;
            selection.CharacterFormat.Name = DefaultFontFamily;

            int startPos = selection.EndPosition;
            selection.SetText(TextSetOptions.None, segment.Text);

            // Apply segment-specific formatting
            if (segment.IsBold || segment.IsItalic || segment.IsStrikethrough || segment.IsCode || segment.IsLink)
            {
                ITextRange? range = selection.GetClone();
                range.SetRange(startPos, selection.EndPosition);

                if (segment.IsBold)
                    range.CharacterFormat.Bold = FormatEffect.On;
                if (segment.IsItalic)
                    range.CharacterFormat.Italic = FormatEffect.On;
                if (segment.IsStrikethrough)
                    range.CharacterFormat.Strikethrough = FormatEffect.On;
                if (segment.IsCode)
                {
                    range.CharacterFormat.Name = CodeFontFamily;
                    range.CharacterFormat.BackgroundColor = Colors.LightGray;
                }
                if (segment.IsLink)
                {
                    range.CharacterFormat.Underline = UnderlineType.Single;
                    range.CharacterFormat.ForegroundColor = Colors.Blue;
                    range.Link = $"\"{segment.LinkUrl}\"";
                }
            }
        }
    }

    private List<FormattedSegment> ParseInlineFormatting(string text)
    {
        List<FormattedSegment> segments = new List<FormattedSegment>();
        int currentPos = 0;

        while (currentPos < text.Length)
        {
            // Try to match inline patterns
            Match match = InlinePatternRegex().Match(text, currentPos);

            if (match.Success && match.Index == currentPos)
            {
                FormattedSegment segment = new FormattedSegment();

                if (match.Groups["bold"].Success)
                {
                    segment.Text = match.Groups["bold"].Value;
                    segment.IsBold = true;
                }
                else if (match.Groups["italic"].Success)
                {
                    segment.Text = match.Groups["italic"].Value;
                    segment.IsItalic = true;
                }
                else if (match.Groups["strike"].Success)
                {
                    segment.Text = match.Groups["strike"].Value;
                    segment.IsStrikethrough = true;
                }
                else if (match.Groups["code"].Success)
                {
                    segment.Text = match.Groups["code"].Value;
                    segment.IsCode = true;
                }
                else if (match.Groups["linktext"].Success)
                {
                    segment.Text = match.Groups["linktext"].Value;
                    segment.IsLink = true;
                    segment.LinkUrl = match.Groups["linkurl"].Value;
                }

                segments.Add(segment);
                currentPos = match.Index + match.Length;
            }
            else
            {
                // Find next match or end of string
                Match nextMatch = InlinePatternRegex().Match(text, currentPos);
                int endPos = nextMatch.Success ? nextMatch.Index : text.Length;

                if (endPos > currentPos)
                {
                    segments.Add(new FormattedSegment { Text = text[currentPos..endPos] });
                    currentPos = endPos;
                }
                else
                {
                    // No more matches, add rest of string
                    segments.Add(new FormattedSegment { Text = text[currentPos..] });
                    break;
                }
            }
        }

        return segments;
    }

    public string ExtractMarkdown(RichEditBox editor)
    {
        if (editor?.Document == null) return string.Empty;

        RichEditTextDocument? document = editor.Document;
        document.GetText(TextGetOptions.None, out string? plainText);
        if (string.IsNullOrEmpty(plainText))
            return string.Empty;

        StringBuilder result = new StringBuilder();
        string[] lines = plainText.Split('\r');

        for (int lineIndex = 0; lineIndex < lines.Length; lineIndex++)
        {
            string line = lines[lineIndex];
            int lineStartPos = GetLineStartPosition(plainText, lineIndex);

            string lineMarkdown = ExtractLineMarkdown(document, line, lineStartPos);
            result.Append(lineMarkdown);

            if (lineIndex < lines.Length - 1)
                result.Append('\n');
        }

        return result.ToString();
    }

    private int GetLineStartPosition(string text, int lineIndex)
    {
        int pos = 0;
        for (int i = 0; i < lineIndex; i++)
        {
            int nextLineEnd = text.IndexOf('\r', pos);
            if (nextLineEnd == -1) break;
            pos = nextLineEnd + 1;
        }
        return pos;
    }

    private string ExtractLineMarkdown(RichEditTextDocument document, string lineText, int lineStartPos)
    {
        if (string.IsNullOrEmpty(lineText))
            return string.Empty;

        StringBuilder result = new StringBuilder();

        // Check for special line prefixes (bullets, checkboxes, etc.)
        (string prefix, int contentStart) = DetectLinePrefix(lineText);

        // Get formatting at start of content to detect headers
        int contentStartPos = lineStartPos + contentStart;
        ITextRange? range = document.GetRange(contentStartPos, contentStartPos + 1);

        // Check if line is a header
        string headerPrefix = DetectHeader(range);
        if (!string.IsNullOrEmpty(headerPrefix))
        {
            result.Append(headerPrefix);
            result.Append(ExtractInlineMarkdown(document, lineText[contentStart..], contentStartPos));
            return result.ToString();
        }

        // Check if line is a blockquote (vertical bar prefix)
        if (lineText.StartsWith("\u2502 "))
        {
            result.Append("> ");
            result.Append(ExtractInlineMarkdown(document, lineText[2..], lineStartPos + 2));
            return result.ToString();
        }

        // Handle task list items
        if (lineText.StartsWith("\u2611 "))
        {
            result.Append("- [x] ");
            result.Append(ExtractInlineMarkdown(document, lineText[2..], lineStartPos + 2));
            return result.ToString();
        }
        if (lineText.StartsWith("\u2610 "))
        {
            result.Append("- [ ] ");
            result.Append(ExtractInlineMarkdown(document, lineText[2..], lineStartPos + 2));
            return result.ToString();
        }

        // Handle bullet list
        if (lineText.StartsWith("\u2022 "))
        {
            result.Append("- ");
            result.Append(ExtractInlineMarkdown(document, lineText[2..], lineStartPos + 2));
            return result.ToString();
        }

        // Handle numbered list (already in plain form)
        Match numberedMatch = ExtractNumberedListRegex().Match(lineText);
        if (numberedMatch.Success)
        {
            result.Append(numberedMatch.Value);
            result.Append(ExtractInlineMarkdown(document, lineText[numberedMatch.Length..], lineStartPos + numberedMatch.Length));
            return result.ToString();
        }

        // Regular line
        result.Append(ExtractInlineMarkdown(document, lineText, lineStartPos));
        return result.ToString();
    }

    private (string prefix, int contentStart) DetectLinePrefix(string lineText)
    {
        if (lineText.StartsWith("\u2022 ")) return ("- ", 2);
        if (lineText.StartsWith("\u2611 ")) return ("- [x] ", 2);
        if (lineText.StartsWith("\u2610 ")) return ("- [ ] ", 2);
        if (lineText.StartsWith("\u2502 ")) return ("> ", 2);

        Match numbered = ExtractNumberedListRegex().Match(lineText);
        if (numbered.Success) return (numbered.Value, numbered.Length);

        return ("", 0);
    }

    private string DetectHeader(ITextRange range)
    {
        float size = range.CharacterFormat.Size;
        FormatEffect bold = range.CharacterFormat.Bold;

        if (bold == FormatEffect.On)
        {
            if (size >= H1FontSize - 1) return "# ";
            if (size >= H2FontSize - 1) return "## ";
            if (size >= H3FontSize - 1) return "### ";
        }

        return string.Empty;
    }

    private string ExtractInlineMarkdown(RichEditTextDocument document, string text, int startPos)
    {
        if (string.IsNullOrEmpty(text))
            return string.Empty;

        StringBuilder result = new StringBuilder();
        int i = 0;

        while (i < text.Length)
        {
            ITextRange? range = document.GetRange(startPos + i, startPos + i + 1);
            ITextCharacterFormat? format = range.CharacterFormat;

            // Find span with same formatting
            int spanEnd = i + 1;
            while (spanEnd < text.Length)
            {
                ITextRange? nextRange = document.GetRange(startPos + spanEnd, startPos + spanEnd + 1);
                if (!FormatMatches(format, nextRange.CharacterFormat))
                    break;
                spanEnd++;
            }

            string spanText = text[i..spanEnd];
            string formattedSpan = ApplyMarkdownFormatting(spanText, format);
            result.Append(formattedSpan);

            i = spanEnd;
        }

        return result.ToString();
    }

    private bool FormatMatches(ITextCharacterFormat a, ITextCharacterFormat b)
    {
        return a.Bold == b.Bold &&
               a.Italic == b.Italic &&
               a.Strikethrough == b.Strikethrough &&
               a.Name == b.Name &&
               a.Underline == b.Underline;
    }

    private string ApplyMarkdownFormatting(string text, ITextCharacterFormat format)
    {
        string result = text;

        // Check for code (monospace font)
        if (format.Name?.Contains("Consolas") == true ||
            format.Name?.Contains("Cascadia") == true ||
            format.Name?.Contains("monospace") == true)
        {
            return $"`{result}`";
        }

        // Check for link
        if (format.Underline == UnderlineType.Single &&
            format.ForegroundColor == Colors.Blue)
        {
            // For links, we'd need to store the URL somewhere
            // For now, just wrap in link syntax with placeholder
            return $"[{result}](url)";
        }

        // Apply inline formatting
        if (format.Strikethrough == FormatEffect.On)
            result = $"~~{result}~~";

        if (format.Bold == FormatEffect.On)
            result = $"**{result}**";

        if (format.Italic == FormatEffect.On)
            result = $"_{result}_";

        return result;
    }

    [GeneratedRegex(@"^(\d+)\. ")]
    private static partial Regex NumberedListRegex();

    [GeneratedRegex(@"^(\d+)\. ")]
    private static partial Regex ExtractNumberedListRegex();

    [GeneratedRegex(@"\*\*(?<bold>[^*]+)\*\*|_(?<italic>[^_]+)_|~~(?<strike>[^~]+)~~|`(?<code>[^`]+)`|\[(?<linktext>[^\]]+)\]\((?<linkurl>[^)]+)\)")]
    private static partial Regex InlinePatternRegex();

    private class FormattedSegment
    {
        public string Text { get; set; } = string.Empty;
        public bool IsBold { get; set; }
        public bool IsItalic { get; set; }
        public bool IsStrikethrough { get; set; }
        public bool IsCode { get; set; }
        public bool IsLink { get; set; }
        public string LinkUrl { get; set; } = string.Empty;
    }
}
