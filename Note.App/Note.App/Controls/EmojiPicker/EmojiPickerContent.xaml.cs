using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System;
using System.Threading.Tasks;

namespace Note.App.Controls.EmojiPicker;

public sealed partial class EmojiPickerContent : UserControl
{
    public event EventHandler<string>? EmojiSelected;
    private bool _dataLoaded;

    public EmojiPickerContent()
    {
        InitializeComponent();
    }

    public async Task LoadDataAsync()
    {
        if (_dataLoaded) return;
        _dataLoaded = true;

        Loader.Visibility = Visibility.Visible;
        CategoryRepeater.Visibility = Visibility.Collapsed;

        // Build / fetch data off the UI thread
        var categories = await Task.Run(() => EmojiData.Categories);

        CategoryRepeater.ItemsSource = categories;
        CategoryRepeater.Visibility = Visibility.Visible;
        Loader.Visibility = Visibility.Collapsed;
    }

    private void EmojiButton_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Content: string emoji })
            EmojiSelected?.Invoke(this, emoji);
    }
}
