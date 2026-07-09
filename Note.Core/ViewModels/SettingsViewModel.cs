using CommunityToolkit.Mvvm.ComponentModel;
using Note.Core.Services;

namespace Note.Core.ViewModels;

public partial class SettingsViewModel : ObservableObject
{
    private readonly ISettingsService _settingsService;
    private readonly IWorkspacePathProvider _workspacePathProvider;

    [ObservableProperty] private int theme;
    [ObservableProperty] private bool showFavoritesSection;
    [ObservableProperty] private bool showPageIconsInSidebar;
    [ObservableProperty] private bool defaultEditorModeIsMarkdown;
    [ObservableProperty] private bool autoSaveOnModeSwitch;
    [ObservableProperty] private int autoSaveIntervalIndex;  // 0=Off, 1=30s, 2=1min, 3=5min
    [ObservableProperty] private bool spellCheckEnabled;
    [ObservableProperty] private int spellCheckLanguage;  // 0=English, 1=French
    [ObservableProperty] private bool showEditorToolbar;
    [ObservableProperty] private bool compactToolbar;
    [ObservableProperty] private bool confirmBeforeDelete;
    [ObservableProperty] private bool showPageCreationDate;

    public string? ActiveWorkspacePath => _workspacePathProvider.GetActiveWorkspaceFolderPath();

    public SettingsViewModel(ISettingsService settingsService, IWorkspacePathProvider workspacePathProvider)
    {
        _settingsService = settingsService;
        _workspacePathProvider = workspacePathProvider;
        theme = settingsService.Theme;
        showFavoritesSection = settingsService.ShowFavoritesSection;
        showPageIconsInSidebar = settingsService.ShowPageIconsInSidebar;
        defaultEditorModeIsMarkdown = settingsService.DefaultEditorModeIsMarkdown;
        autoSaveOnModeSwitch = settingsService.AutoSaveOnModeSwitch;
        autoSaveIntervalIndex = SecondsToIndex(settingsService.AutoSaveIntervalSeconds);
        spellCheckEnabled = settingsService.SpellCheckEnabled;
        spellCheckLanguage = settingsService.SpellCheckLanguage;
        showEditorToolbar = settingsService.ShowEditorToolbar;
        compactToolbar = settingsService.CompactToolbar;
        confirmBeforeDelete = settingsService.ConfirmBeforeDelete;
        showPageCreationDate = settingsService.ShowPageCreationDate;
    }

    partial void OnThemeChanged(int value) => _settingsService.Theme = value;
    partial void OnShowFavoritesSectionChanged(bool value) => _settingsService.ShowFavoritesSection = value;
    partial void OnShowPageIconsInSidebarChanged(bool value) => _settingsService.ShowPageIconsInSidebar = value;
    partial void OnDefaultEditorModeIsMarkdownChanged(bool value) => _settingsService.DefaultEditorModeIsMarkdown = value;
    partial void OnAutoSaveOnModeSwitchChanged(bool value) => _settingsService.AutoSaveOnModeSwitch = value;
    partial void OnAutoSaveIntervalIndexChanged(int value) => _settingsService.AutoSaveIntervalSeconds = IndexToSeconds(value);
    partial void OnSpellCheckEnabledChanged(bool value) => _settingsService.SpellCheckEnabled = value;
    partial void OnSpellCheckLanguageChanged(int value) => _settingsService.SpellCheckLanguage = value;
    partial void OnShowEditorToolbarChanged(bool value) => _settingsService.ShowEditorToolbar = value;
    partial void OnCompactToolbarChanged(bool value) => _settingsService.CompactToolbar = value;
    partial void OnConfirmBeforeDeleteChanged(bool value) => _settingsService.ConfirmBeforeDelete = value;
    partial void OnShowPageCreationDateChanged(bool value) => _settingsService.ShowPageCreationDate = value;

    private static int SecondsToIndex(int seconds) => seconds switch
    {
        30 => 1,
        60 => 2,
        300 => 3,
        _ => 0
    };

    private static int IndexToSeconds(int index) => index switch
    {
        1 => 30,
        2 => 60,
        3 => 300,
        _ => 0
    };
}
