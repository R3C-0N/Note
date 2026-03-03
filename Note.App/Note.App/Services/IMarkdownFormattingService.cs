using Microsoft.UI.Xaml.Controls;

namespace Note.App.Services;

public interface IMarkdownFormattingService
{
    void ApplyFormatting(string markdown, RichEditBox editor);
    string ExtractMarkdown(RichEditBox editor);
}
