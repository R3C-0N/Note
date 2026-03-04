using System;

namespace Note.Views.Components;

public class MarkdownContentChangedEventArgs : EventArgs
{
    public string Markdown { get; }

    public MarkdownContentChangedEventArgs(string markdown)
    {
        Markdown = markdown;
    }
}
