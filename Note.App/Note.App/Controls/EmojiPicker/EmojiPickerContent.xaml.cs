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
    public Task LoadDataAsync()
    {
        if (_dataLoaded) return Task.CompletedTask;
        _dataLoaded = true;

        Loader.Visibility = Visibility.Visible;

        // Stay on the UI thread end-to-end. The data is in-memory and fast; jumping
        // to the thread pool only created races with ItemsRepeater's binding.
        categories = Categories;

        if (this.FindName("FlatRepeater") is ItemsRepeater repeater)
        {
            // ItemsRepeater observes ObservableCollection natively. Resetting
            // ItemsSource on every CollectionChanged event re-entered the binding
            // system mid-mutation and was a likely contributor to the CFG crash.
            repeater.ItemsSource = categories;
        }

        Loader.Visibility = Visibility.Collapsed;
        return Task.CompletedTask;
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
