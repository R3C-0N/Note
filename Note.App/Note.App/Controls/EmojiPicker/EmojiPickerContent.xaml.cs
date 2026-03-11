using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Threading.Tasks;
using static Note.App.Controls.EmojiPicker.EmojiData;

namespace Note.App.Controls.EmojiPicker;

public sealed partial class EmojiPickerContent : UserControl
{
    public event EventHandler<string>? EmojiSelected;
    private bool _dataLoaded;


    public EmojiPickerContent()
    {
        InitializeComponent();
    }


    EmojiCategories? categories;
    public async Task LoadDataAsync()
    {
        if (_dataLoaded) return;
        _dataLoaded = true;

        Loader.Visibility = Visibility.Visible;

        await Task.Delay(10); // Simulate loading delay

        FlatRepeater.Visibility = Visibility.Collapsed;

        // Build / fetch data off the UI thread
        categories = await Task.Run(() => Categories);

        categories?.CollectionChanged += (s, e) =>
        {
            // Force refresh on collection changes (e.g. when loading more items)
            FlatRepeater.ItemsSource = null;
            FlatRepeater.ItemsSource = categories;
        };


        FlatRepeater.ItemsSource = (ObservableCollection<EmojiItem>)categories;
        FlatRepeater.Visibility = Visibility.Visible;
        Loader.Visibility = Visibility.Collapsed;
    }

    private async void ScrollViewer_ViewChanged(object sender, ScrollViewerViewChangedEventArgs e)
    {
        if (e.IsIntermediate) return;

        var scroller = (ScrollViewer)sender;
        var distanceToEnd = scroller.ExtentHeight - (scroller.VerticalOffset + scroller.ViewportHeight);

        // trigger if within 2 viewports of the end
        if (distanceToEnd <= 2.0 * scroller.ViewportHeight && categories is not null
                                                           && categories.HasMoreItems && !categories.Busy)
        {
            // show an indeterminate progress UI
            Loader.Visibility = Visibility.Visible;

            await categories.LoadMoreItemsAsync(1);

            Loader.Visibility = Visibility.Collapsed;
        }
    }

    private void Emoji_Tapped(object sender, RoutedEventArgs e)
    {
        if (sender is TextBlock { Text: { } emoji })
            EmojiSelected?.Invoke(this, emoji);
    }
}
