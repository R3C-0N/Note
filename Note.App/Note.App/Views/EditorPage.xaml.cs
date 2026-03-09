using System;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Note.App.Controls;
using Note.Core.Services;
using Note.Core.ViewModels;
using Note.Views.Components;
using Windows.System;
using Windows.UI.Core;

namespace Note.App.Views;

public sealed partial class EditorPage : Page
{
    private EditorViewModel? vm;
    public EditorViewModel ViewModel => vm ??= App.Current.Services.GetService<EditorViewModel>()!;

    private readonly ISettingsService _settings;
    private DispatcherTimer? _autoSaveTimer;

    private bool suppressContentChanged;
    private bool isLoadingContent;

    public EditorPage()
    {
        InitializeComponent();
        _settings = App.Current.Services.GetService<ISettingsService>()!;
        KeyDown += EditorPage_KeyDown;
        Unloaded += (s, e) => _autoSaveTimer?.Stop();
        InitDebounceTimer();
        TitleTextBox.TextChanged += (s, e) => { if (!isLoadingContent) RestartDebounce(); };
    }

    private void InitDebounceTimer()
    {
        _autoSaveTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        _autoSaveTimer.Tick += async (s, e) =>
        {
            _autoSaveTimer!.Stop();
            await ViewModel.SaveAsync();
        };
    }

    private void RestartDebounce()
    {
        _autoSaveTimer?.Stop();
        _autoSaveTimer?.Start();
    }

    public async Task LoadPageAsync(Guid pageId)
    {
        isLoadingContent = true;
        suppressContentChanged = true;

        try
        {
            await ViewModel.LoadPageAsync(pageId);
            Editor.Markdown = ViewModel.Content;

            if (_settings.DefaultEditorModeIsMarkdown)
                ViewModel.IsRawMode = true;
        }
        finally
        {
            isLoadingContent = false;
            suppressContentChanged = false;
        }
    }

    public RichMarkdownBoxOptions GetEditorOptions() => new RichMarkdownBoxOptions
    {
        IsSpellCheckEnabled = _settings.SpellCheckEnabled,
        ShowToolbar = _settings.ShowEditorToolbar,
        IsToolbarCompact = _settings.CompactToolbar
    };

    private void IconButton_Click(object sender, RoutedEventArgs e)
    {
        var picker = new EmojiPickerFlyout();
        picker.EmojiSelected += (s, emoji) => ViewModel.UpdateIconCommand.Execute(emoji);
        picker.ShowAt(IconButton);
    }

    private void Editor_ContentChanged(object sender, MarkdownContentChangedEventArgs e)
    {
        if (suppressContentChanged || isLoadingContent) return;
        ViewModel.Content = e.Markdown;
        RestartDebounce();
    }

    private async void ModeToggle_Toggled(object sender, RoutedEventArgs e)
    {
        if (_settings.AutoSaveOnModeSwitch && ViewModel.HasUnsavedChanges)
            await ViewModel.SaveAsync();
        ViewModel.IsRawMode = ModeToggle.IsOn;
    }

    private async void EditorPage_KeyDown(object sender, KeyRoutedEventArgs e)
    {
        CoreVirtualKeyStates ctrlState = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control);
        bool isCtrlDown = ctrlState.HasFlag(CoreVirtualKeyStates.Down);

        if (!isCtrlDown) return;

        switch (e.Key)
        {
            case VirtualKey.S:
                _autoSaveTimer?.Stop();
                await ViewModel.SaveAsync();
                e.Handled = true;
                break;
            case VirtualKey.E:
                if (_settings.AutoSaveOnModeSwitch && ViewModel.HasUnsavedChanges)
                    await ViewModel.SaveAsync();
                ViewModel.ToggleModeCommand.Execute(null);
                e.Handled = true;
                break;
            case VirtualKey.B:
                Editor.ApplyFormat("Bold");
                e.Handled = true;
                break;
            case VirtualKey.I:
                Editor.ApplyFormat("Italic");
                e.Handled = true;
                break;
            case VirtualKey.K:
                Editor.ApplyFormat("Link");
                e.Handled = true;
                break;
        }
    }

    public string GetModeText(bool isRawMode) =>
        isRawMode ? "Editing" : "Viewing";

    public string GetFavoriteGlyph(bool isFavorite) =>
        isFavorite ? "\uE735" : "\uE734";
}
