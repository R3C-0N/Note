namespace Note.Core.Services;

public interface IMarkdownService
{
    string ToHtml(string markdown);
}