namespace Note.Views.Components;

public class RichMarkdownBoxOptions
{
    // Inline formatting
    public bool ShowBold { get; set; } = true;
    public bool ShowItalic { get; set; } = true;
    public bool ShowStrikethrough { get; set; } = true;
    public bool ShowCode { get; set; } = true;
    public bool ShowLink { get; set; } = true;

    // Headers
    public bool ShowH1 { get; set; } = true;
    public bool ShowH2 { get; set; } = true;
    public bool ShowH3 { get; set; } = true;

    // Lists
    public bool ShowBulletList { get; set; } = true;
    public bool ShowNumberedList { get; set; } = true;
    public bool ShowTaskList { get; set; } = true;

    // Other
    public bool ShowQuote { get; set; } = true;

    // Toolbar visibility
    public bool ShowToolbar { get; set; } = true;
    public bool IsToolbarCompact { get; set; } = true;

    // Editor settings
    public bool IsSpellCheckEnabled { get; set; } = true;
    public string SpellCheckLanguage { get; set; } = "en-US";
    public string PlaceholderText { get; set; } = "";
}
