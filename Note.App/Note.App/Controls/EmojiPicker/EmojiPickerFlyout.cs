using System;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace Note.App.Controls.EmojiPicker;

public class EmojiPickerFlyout
{
    private static readonly Lazy<EmojiPickerFlyout> instance = new(() => new EmojiPickerFlyout());
    public static EmojiPickerFlyout Instance => instance.Value;

    private readonly Flyout flyout;
    private readonly EmojiPickerContent content;
    private EventHandler<string>? currentHandler;

    private EmojiPickerFlyout()
    {
        content = new EmojiPickerContent();
        content.EmojiSelected += OnEmojiSelected;

        flyout = new Flyout
        {
            Content = content,
            Placement = FlyoutPlacementMode.BottomEdgeAlignedLeft
        };

        flyout.Opening += OnFlyoutOpening;
    }

    private async void OnFlyoutOpening(object? sender, object e)
    {
        try
        {
            // Lazy-load emoji data on first open (or if not yet loaded)
            await content.LoadDataAsync();
        }
        catch (Exception)
        {
            // Handle exceptions gracefully, e.g. log error, show fallback UI, etc.
            await Console.Error.WriteLineAsync("Failed to load emoji data.");
        }
    }

    public void ShowAt(FrameworkElement target, EventHandler<string> handler)
    {
        currentHandler = handler;
        flyout.ShowAt(target);
    }

    private void OnEmojiSelected(object? sender, string emoji)
    {
        currentHandler?.Invoke(this, emoji);
        flyout.Hide();
    }
}
