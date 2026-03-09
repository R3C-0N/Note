using System;
using System.IO;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.Core.ViewModels;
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
        DatabasePathText.Text = ViewModel.DatabasePath;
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

    private async void OpenFolder_Click(object sender, RoutedEventArgs e)
    {
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        await Launcher.LaunchFolderPathAsync(localAppData);
    }

    private async void BackupDatabase_Click(object sender, RoutedEventArgs e)
    {
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string sourceDb = Path.Combine(localAppData, "note.db");
        string timestamp = DateTime.Now.ToString("yyyyMMdd_HHmmss");
        string backupPath = Path.Combine(localAppData, $"note_backup_{timestamp}.db");

        try
        {
            if (File.Exists(sourceDb))
            {
                File.Copy(sourceDb, backupPath);
                var dialog = new ContentDialog
                {
                    Title = "Backup Created",
                    Content = $"Backup saved to:\n{backupPath}",
                    CloseButtonText = "OK",
                    XamlRoot = XamlRoot
                };
                await dialog.ShowAsync();
            }
            else
            {
                var dialog = new ContentDialog
                {
                    Title = "Backup Failed",
                    Content = "Database file not found.",
                    CloseButtonText = "OK",
                    XamlRoot = XamlRoot
                };
                await dialog.ShowAsync();
            }
        }
        catch (Exception ex)
        {
            var dialog = new ContentDialog
            {
                Title = "Backup Failed",
                Content = ex.Message,
                CloseButtonText = "OK",
                XamlRoot = XamlRoot
            };
            await dialog.ShowAsync();
        }
    }

    public double GetToolbarOpacity(bool showToolbar) => showToolbar ? 1.0 : 0.4;
}
