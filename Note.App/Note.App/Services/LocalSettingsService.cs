using System;
using Note.Core.Services;
using Windows.Storage;

namespace Note.App.Services;

public class LocalSettingsService : ISettingsService
{
    private readonly ApplicationDataContainer _settings = ApplicationData.Current.LocalSettings;

    public event EventHandler<string>? SettingChanged;

    private T Get<T>(string key, T defaultValue)
    {
        if (_settings.Values.TryGetValue(key, out var value) && value is T t)
            return t;
        return defaultValue;
    }

    private void Set<T>(string key, T value)
    {
        _settings.Values[key] = value;
        SettingChanged?.Invoke(this, key);
    }

    public int Theme
    {
        get => Get("Theme", 0);
        set => Set("Theme", value);
    }

    public bool ShowFavoritesSection
    {
        get => Get("ShowFavoritesSection", true);
        set => Set("ShowFavoritesSection", value);
    }

    public bool ShowPageIconsInSidebar
    {
        get => Get("ShowPageIconsInSidebar", true);
        set => Set("ShowPageIconsInSidebar", value);
    }

    public bool DefaultEditorModeIsMarkdown
    {
        get => Get("DefaultEditorModeIsMarkdown", false);
        set => Set("DefaultEditorModeIsMarkdown", value);
    }

    public bool AutoSaveOnModeSwitch
    {
        get => Get("AutoSaveOnModeSwitch", true);
        set => Set("AutoSaveOnModeSwitch", value);
    }

    public int AutoSaveIntervalSeconds
    {
        get => Get("AutoSaveIntervalSeconds", 0);
        set => Set("AutoSaveIntervalSeconds", value);
    }

    public bool SpellCheckEnabled
    {
        get => Get("SpellCheckEnabled", true);
        set => Set("SpellCheckEnabled", value);
    }

    public int SpellCheckLanguage
    {
        get => Get("SpellCheckLanguage", 0);
        set => Set("SpellCheckLanguage", value);
    }

    public bool ShowEditorToolbar
    {
        get => Get("ShowEditorToolbar", true);
        set => Set("ShowEditorToolbar", value);
    }

    public bool CompactToolbar
    {
        get => Get("CompactToolbar", true);
        set => Set("CompactToolbar", value);
    }

    public bool ConfirmBeforeDelete
    {
        get => Get("ConfirmBeforeDelete", true);
        set => Set("ConfirmBeforeDelete", value);
    }

    public bool ShowPageCreationDate
    {
        get => Get("ShowPageCreationDate", false);
        set => Set("ShowPageCreationDate", value);
    }
}
