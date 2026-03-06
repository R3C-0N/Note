using System;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace Note.App.Controls;

public class EmojiPickerFlyout
{
    private readonly Flyout _flyout;

    public event EventHandler<string>? EmojiSelected;

    private static readonly string[] Frequent =
        ["📁", "📄", "📝", "✅", "⭐", "🔥", "💡", "🎯", "📌", "🔖", "📊", "📈", "💼", "🔑", "❤️", "🎉"];

    private static readonly string[] Objects =
        ["📱", "💻", "🖥️", "⌨️", "📷", "🎵", "🎮", "🔧", "⚙️", "🔍", "🕯️", "🔋", "📡", "🗑️", "📦", "🔒"];

    private static readonly string[] Nature =
        ["🌿", "🌸", "🌊", "☀️", "🌙", "🌈", "🌱", "🌳", "🍀", "🦋", "🐬", "🦅", "🌺", "🌻", "🍂", "❄️"];

    private static readonly string[] Activities =
        ["✏️", "📚", "🎓", "🎸", "🎨", "⚽", "🧩", "🎲", "🎭", "🎤", "🎯", "🎪", "🏆", "🎗️", "🎀", "🎁"];

    private static readonly string[] Food =
        ["🍎", "🍕", "🍔", "🍜", "🍣", "☕", "🍰", "🥗", "🍇", "🥑", "🍳", "🍫", "🍩", "🥐", "🫐", "🍓"];

    private static readonly string[] Travel =
        ["✈️", "🚀", "🌍", "🗺️", "🏔️", "🏖️", "🚂", "⛵", "🏠", "🏙️", "🗼", "🏛️", "🚁", "🚗", "🛳️", "🏕️"];

    private static readonly string[] Symbols =
        ["❤️", "⭐", "✅", "❌", "⚠️", "🔴", "🟡", "🟢", "🔵", "💜", "🔔", "📢", "✨", "🎉", "💎", "🏅"];

    public EmojiPickerFlyout()
    {
        var panel = new StackPanel { Width = 292, Padding = new Thickness(4) };

        AddSection(panel, "Frequent", Frequent);
        AddSection(panel, "Objects", Objects);
        AddSection(panel, "Nature", Nature);
        AddSection(panel, "Activities", Activities);
        AddSection(panel, "Food", Food);
        AddSection(panel, "Travel", Travel);
        AddSection(panel, "Symbols", Symbols);

        var scrollViewer = new ScrollViewer
        {
            Content = panel,
            MaxHeight = 340,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };

        _flyout = new Flyout
        {
            Content = scrollViewer,
            Placement = FlyoutPlacementMode.BottomEdgeAlignedLeft
        };
    }

    public void ShowAt(FrameworkElement target) => _flyout.ShowAt(target);

    private void AddSection(StackPanel parent, string header, string[] emojis)
    {
        parent.Children.Add(new TextBlock
        {
            Text = header,
            FontSize = 11,
            Opacity = 0.6,
            Margin = new Thickness(2, 8, 0, 2)
        });

        StackPanel? row = null;
        for (int i = 0; i < emojis.Length; i++)
        {
            if (i % 8 == 0)
            {
                row = new StackPanel { Orientation = Orientation.Horizontal };
                parent.Children.Add(row);
            }

            var emoji = emojis[i];
            var btn = new Button
            {
                Content = emoji,
                FontSize = 18,
                Width = 34,
                Height = 34,
                Padding = new Thickness(0),
                MinWidth = 0,
                MinHeight = 0
            };
            btn.Click += (s, e) =>
            {
                EmojiSelected?.Invoke(this, emoji);
                _flyout.Hide();
            };
            row!.Children.Add(btn);
        }
    }
}
