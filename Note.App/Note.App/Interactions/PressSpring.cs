using System.Numerics;
using Microsoft.UI.Composition;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Input;

namespace Note.App.Interactions;

/// <summary>
/// Attached behaviour that gives any <see cref="UIElement"/> the "jelly" press feel:
/// it springs down (with a slight extra vertical flatten) while pressed and springs
/// back on release, using Composition natural-motion animations so it is cheap and
/// works on top of the element's existing template.
///
/// Usage (XAML):
///   <Button interactions:PressSpring.IsEnabled="True" ... />
/// or via a Setter in a Style:
///   <Setter Property="interactions:PressSpring.IsEnabled" Value="True" />
/// </summary>
public static class PressSpring
{
    // How far the element squishes while pressed.
    private static readonly Vector3 PressedScale = new(0.96f, 0.93f, 1f);
    private static readonly Vector3 RestScale = Vector3.One;

    public static readonly DependencyProperty IsEnabledProperty =
        DependencyProperty.RegisterAttached(
            "IsEnabled",
            typeof(bool),
            typeof(PressSpring),
            new PropertyMetadata(false, OnIsEnabledChanged));

    public static bool GetIsEnabled(DependencyObject obj) => (bool)obj.GetValue(IsEnabledProperty);

    public static void SetIsEnabled(DependencyObject obj, bool value) => obj.SetValue(IsEnabledProperty, value);

    private static void OnIsEnabledChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is not UIElement element)
            return;

        var enabled = (bool)e.NewValue;
        // Always detach first so re-setting the value never double-subscribes.
        element.PointerPressed -= OnPointerPressed;
        element.PointerReleased -= OnPointerReleased;
        element.PointerExited -= OnPointerReleased;
        element.PointerCanceled -= OnPointerReleased;
        element.PointerCaptureLost -= OnPointerReleased;

        if (element is FrameworkElement fe)
            fe.SizeChanged -= OnSizeChanged;

        if (!enabled)
            return;

        element.PointerPressed += OnPointerPressed;
        element.PointerReleased += OnPointerReleased;
        element.PointerExited += OnPointerReleased;
        element.PointerCanceled += OnPointerReleased;
        element.PointerCaptureLost += OnPointerReleased;

        if (element is FrameworkElement fe2)
        {
            fe2.SizeChanged += OnSizeChanged;
            UpdateCenterPoint(fe2);
        }
    }

    private static void OnSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (sender is FrameworkElement fe)
            UpdateCenterPoint(fe);
    }

    private static void UpdateCenterPoint(FrameworkElement fe)
    {
        var visual = ElementCompositionPreview.GetElementVisual(fe);
        visual.CenterPoint = new Vector3((float)(fe.ActualWidth / 2), (float)(fe.ActualHeight / 2), 0f);
    }

    private static void OnPointerPressed(object sender, PointerRoutedEventArgs e) =>
        Animate((UIElement)sender, PressedScale, dampingRatio: 0.7f, periodMs: 30);

    private static void OnPointerReleased(object sender, PointerRoutedEventArgs e) =>
        Animate((UIElement)sender, RestScale, dampingRatio: 0.45f, periodMs: 50);

    private static void Animate(UIElement element, Vector3 target, float dampingRatio, double periodMs)
    {
        var visual = ElementCompositionPreview.GetElementVisual(element);

        // Keep the pivot centred even if a press arrives before the first SizeChanged.
        if (element is FrameworkElement fe && visual.CenterPoint == Vector3.Zero)
            UpdateCenterPoint(fe);

        var spring = visual.Compositor.CreateSpringVector3Animation();
        spring.DampingRatio = dampingRatio;
        spring.Period = System.TimeSpan.FromMilliseconds(periodMs);
        spring.FinalValue = target;
        visual.StartAnimation("Scale", spring);
    }
}
