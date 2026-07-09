namespace Note.Core.Services;

public interface ISettingsService
{
    int Theme { get; set; }                    // 0=System, 1=Light, 2=Dark
    bool ShowFavoritesSection { get; set; }
    bool ShowPageIconsInSidebar { get; set; }
    bool DefaultEditorModeIsMarkdown { get; set; }
    bool AutoSaveOnModeSwitch { get; set; }
    int AutoSaveIntervalSeconds { get; set; }  // 0=off, 30, 60, 300
    bool SpellCheckEnabled { get; set; }
    int SpellCheckLanguage { get; set; }       // 0=English, 1=French
    bool ShowEditorToolbar { get; set; }
    bool CompactToolbar { get; set; }
    bool ConfirmBeforeDelete { get; set; }
    bool ShowPageCreationDate { get; set; }

    event EventHandler<string> SettingChanged;
}
