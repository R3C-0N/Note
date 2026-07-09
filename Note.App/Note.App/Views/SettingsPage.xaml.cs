using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.Core.Services;
using Note.Core.ViewModels;
using Note.Data.Repositories;
using System;
using Windows.System;

namespace Note.App.Views;

public sealed partial class SettingsPage : Page
{
    private SettingsViewModel? vm;
    public SettingsViewModel ViewModel => vm ??= App.Current.Services.GetService<SettingsViewModel>()!;

    public SettingsPage()
    {
        InitializeComponent();
    }

    private void SettingsPage_Loaded(object sender, RoutedEventArgs e)
    {
        ThemeComboBox.SelectedIndex = ViewModel.Theme;
        DefaultModeComboBox.SelectedIndex = ViewModel.DefaultEditorModeIsMarkdown ? 1 : 0;
        AutoSaveIntervalComboBox.SelectedIndex = ViewModel.AutoSaveIntervalIndex;
        SpellCheckLanguageComboBox.SelectedIndex = ViewModel.SpellCheckLanguage;
        ActiveWorkspacePathText.Text = ViewModel.ActiveWorkspacePath ?? "(no workspace selected)";
    }

    private void ThemeComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ViewModel.Theme = ThemeComboBox.SelectedIndex;
        if (XamlRoot?.Content is FrameworkElement root)
        {
            root.RequestedTheme = ThemeComboBox.SelectedIndex switch
            {
                1 => ElementTheme.Light,
                2 => ElementTheme.Dark,
                _ => ElementTheme.Default
            };
        }
    }

    private void DefaultModeComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ViewModel.DefaultEditorModeIsMarkdown = DefaultModeComboBox.SelectedIndex == 1;
    }

    private void AutoSaveIntervalComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ViewModel.AutoSaveIntervalIndex = AutoSaveIntervalComboBox.SelectedIndex;
    }

    private void SpellCheckLanguageComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ViewModel.SpellCheckLanguage = SpellCheckLanguageComboBox.SelectedIndex;
    }

    private async void OpenWorkspaceFolder_Click(object sender, RoutedEventArgs e)
    {
        var path = ViewModel.ActiveWorkspacePath;
        if (!string.IsNullOrEmpty(path) && System.IO.Directory.Exists(path))
            await Launcher.LaunchFolderPathAsync(path);
    }

    private async void AddWorkspace_Click(object sender, RoutedEventArgs e)
    {
        var pathProvider = App.Current.Services.GetService<IWorkspacePathProvider>();
        var workspaceRepo = App.Current.Services.GetService<IWorkspaceRepository>();
        if (pathProvider == null || workspaceRepo == null) return;

        nint hwnd = WinRT.Interop.WindowNative.GetWindowHandle(App.Current.MainWindow);

        var dialog = new WorkspacePickerDialog
        {
            XamlRoot = XamlRoot,
            WindowHandle = hwnd
        };

        var result = await dialog.ShowAsync();
        if (result == ContentDialogResult.Primary && dialog.SelectedFolderPath != null)
        {
            if (dialog.IsLoadMode && dialog.ExistingWorkspaceId is Guid existingId)
            {
                await pathProvider.RegisterWorkspaceAsync(existingId, dialog.SelectedFolderPath);
                await pathProvider.SetActiveWorkspaceAsync(existingId);
            }
            else
            {
                var id = Guid.NewGuid();
                await pathProvider.RegisterWorkspaceAsync(id, dialog.SelectedFolderPath);
                await pathProvider.SetActiveWorkspaceAsync(id);

                var workspace = new Note.Data.Models.Workspace
                {
                    Id = id,
                    Name = string.IsNullOrWhiteSpace(dialog.WorkspaceName) ? "My Notes" : dialog.WorkspaceName,
                    Icon = "\uE821",
                    CreatedAt = DateTime.UtcNow,
                    UpdatedAt = DateTime.UtcNow
                };
                await workspaceRepo.AddAsync(workspace);
            }

            ActiveWorkspacePathText.Text = ViewModel.ActiveWorkspacePath ?? "(no workspace selected)";
        }
    }

    public double GetToolbarOpacity(bool showToolbar) => showToolbar ? 1.0 : 0.4;

    public double GetSettingOpacity(bool enabled) => enabled ? 1.0 : 0.4;
}
