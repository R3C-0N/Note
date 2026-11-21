using System;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Note.App.Controls;

/// <summary>
/// A pill "segmented control": a track hosting mutually-exclusive segment buttons.
/// Items are supplied as a comma-separated <see cref="Options"/> string; the chosen
/// index is exposed via the two-way <see cref="SelectedIndex"/> property. Matches the
/// Professional-Jelly mockup (selected segment raised, press spring on every segment).
/// </summary>
public sealed partial class SegmentedControl : UserControl
{
    public event EventHandler<int>? SelectionChanged;

    public SegmentedControl()
    {
        InitializeComponent();
    }

    public static readonly DependencyProperty OptionsProperty =
        DependencyProperty.Register(
            nameof(Options),
            typeof(string),
            typeof(SegmentedControl),
            new PropertyMetadata(string.Empty, OnOptionsChanged));

    public string Options
    {
        get => (string)GetValue(OptionsProperty);
        set => SetValue(OptionsProperty, value);
    }

    public static readonly DependencyProperty SelectedIndexProperty =
        DependencyProperty.Register(
            nameof(SelectedIndex),
            typeof(int),
            typeof(SegmentedControl),
            new PropertyMetadata(0, OnSelectedIndexChanged));

    public int SelectedIndex
    {
        get => (int)GetValue(SelectedIndexProperty);
        set => SetValue(SelectedIndexProperty, value);
    }

    private static void OnOptionsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
        => ((SegmentedControl)d).RebuildSegments();

    private static void OnSelectedIndexChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var control = (SegmentedControl)d;
        control.UpdateVisuals();
        control.SelectionChanged?.Invoke(control, (int)e.NewValue);
    }

    private void RebuildSegments()
    {
        SegmentPanel.Children.Clear();
        if (string.IsNullOrWhiteSpace(Options))
            return;

        var labels = Options.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        for (var i = 0; i < labels.Length; i++)
        {
            var index = i;
            var button = new Button { Content = labels[i], Tag = index };
            button.Click += (_, _) => SelectedIndex = index;
            SegmentPanel.Children.Add(button);
        }

        UpdateVisuals();
    }

    private void UpdateVisuals()
    {
        var selectedStyle = (Style)Resources["SegmentItemSelectedStyle"];
        var unselectedStyle = (Style)Resources["SegmentItemUnselectedStyle"];

        for (var i = 0; i < SegmentPanel.Children.Count; i++)
        {
            if (SegmentPanel.Children[i] is Button button)
                button.Style = i == SelectedIndex ? selectedStyle : unselectedStyle;
        }
    }
}
