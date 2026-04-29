using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Input;
using FlaUI.Core.Tools;
using Xunit;

namespace Note.UITests;

[Collection("UI")]
public class EmojiPickerTests
{
    private readonly AppFixture _fixture;

    public EmojiPickerTests(AppFixture fixture) => _fixture = fixture;

    private static readonly string[] ExpectedCategories =
    [
        "Frequent", "People", "Animals", "Objects", "Nature",
        "Activities", "Food & Drink", "Travel & Places", "Symbols"
    ];

    [Fact]
    public void Picker_Loads_Every_Category_When_Scrolled_To_End()
    {
        var window = _fixture.MainWindow;

        // 1. Wait for the page tree to render (it appears after the workspace
        //    initializes asynchronously after the dialog closes).
        var tree = Retry.WhileNull(
            () => window.FindFirstDescendant(cf => cf.ByControlType(ControlType.Tree)),
            timeout: TimeSpan.FromSeconds(15)).Result
            ?? throw new InvalidOperationException("Page tree did not appear within 15s after workspace init.");

        // 2. Click the "+ New" SplitButton. Match by control type so we don't
        //    accidentally pick up the inner TextBlock.
        var newButton = Retry.WhileNull(
            () => window.FindFirstDescendant(cf =>
                (cf.ByControlType(ControlType.SplitButton).Or(cf.ByControlType(ControlType.Button)))
                    .And(cf.ByName("+ New"))),
            timeout: TimeSpan.FromSeconds(10)
        ).Result?.AsButton()
            ?? throw new InvalidOperationException("'+ New' button not found on shell.");

        _fixture.BringToForeground();
        newButton.Focus();
        Thread.Sleep(150);
        // Prefer Invoke (works regardless of foreground state); fall back to mouse click.
        if (newButton.Patterns.Invoke.IsSupported)
            newButton.Patterns.Invoke.Pattern.Invoke();
        else
            newButton.Click();

        // 3. Wait for at least one TreeViewItem to render, then drive the
        //    "Change Icon" context-menu entry. Right-click is more deterministic
        //    than guessing which inner Button is the icon vs. the expand chevron.
        var treeItem = Retry.WhileNull(
            () =>
            {
                var items = tree.FindAllDescendants(cf => cf.ByControlType(ControlType.TreeItem));
                return items.Length > 0 ? items.Last() : null;
            },
            timeout: TimeSpan.FromSeconds(15)
        ).Result;

        if (treeItem is null)
        {
            var shotPath = System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                $"NoteApp-UITest-no-tree-item-{DateTime.Now:yyyyMMdd-HHmmss}.png");
            try
            {
                using var bmp = FlaUI.Core.Capturing.Capture.Element(_fixture.MainWindow).Bitmap;
                bmp.Save(shotPath, System.Drawing.Imaging.ImageFormat.Png);
            }
            catch { /* best-effort */ }
            throw new InvalidOperationException(
                $"No TreeView item appeared after creating a page. Screenshot: {shotPath}");
        }

        // Click the icon button on the page — same path users take. The XAML places
        // a Button (with the page-icon TextBlock as content) in column 0 of the
        // TreeViewItem template; it's the only Button inside the item when the page
        // has no children (no expand chevron is rendered).
        var iconBtn = Retry.WhileNull(
            () => treeItem.FindFirstDescendant(cf => cf.ByControlType(ControlType.Button)),
            timeout: TimeSpan.FromSeconds(5)
        ).Result?.AsButton()
            ?? throw new InvalidOperationException("Icon button not found inside the page tree item.");

        Console.WriteLine($"[test] icon btn bounds: {iconBtn.BoundingRectangle}");
        _fixture.BringToForeground();
        if (iconBtn.Patterns.Invoke.IsSupported)
            iconBtn.Patterns.Invoke.Pattern.Invoke();
        else
            iconBtn.Click();
        Thread.Sleep(400);

        // 4. Wait for the emoji flyout to render. Search the whole desktop tree
        //    since WinUI flyouts can render in popup windows.
        WaitForCategoryVisible(_fixture.Automation, ExpectedCategories[0], timeout: TimeSpan.FromSeconds(15));

        // 4. Scroll to the bottom of the picker repeatedly until no new categories
        //    appear, then assert every expected header is visible somewhere in
        //    the (potentially virtualized) tree.
        var seen = new HashSet<string>();
        const int maxScrolls = 30;
        for (var i = 0; i < maxScrolls; i++)
        {
            CollectVisibleCategories(_fixture.Automation, seen);
            if (seen.Count >= ExpectedCategories.Length) break;
            ScrollPickerToEnd(_fixture.Automation);
            Thread.Sleep(400); // let LoadMoreItemsAsync finish (10ms artificial delay + render)
        }

        var missing = ExpectedCategories.Except(seen).ToArray();
        Assert.True(missing.Length == 0,
            $"Emoji picker did not load every category after scrolling. Missing: {string.Join(", ", missing)}. " +
            $"Saw: {string.Join(", ", seen)}.");
    }

    private void WaitForCategoryVisible(FlaUI.UIA3.UIA3Automation automation, string categoryName, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        var notePid = _fixture.App.ProcessId;
        while (DateTime.UtcNow < deadline)
        {
            // Scope the search to Note.App's process to keep UIA from timing out
            // walking unrelated desktop windows once the picker is fully populated.
            var desktop = automation.GetDesktop();
            try
            {
                var hit = desktop.FindFirstDescendant(cf =>
                    cf.ByProcessId(notePid)
                        .And(cf.ByControlType(ControlType.Text))
                        .And(cf.ByName(categoryName)));
                if (hit is not null) return;
            }
            catch (System.Runtime.InteropServices.COMException) { /* transient UIA timeout — retry */ }
            Thread.Sleep(200);
        }

        var shotPath = System.IO.Path.Combine(
            System.IO.Path.GetTempPath(),
            $"NoteApp-UITest-failure-{DateTime.Now:yyyyMMdd-HHmmss}.png");
        try
        {
            using var bmp = FlaUI.Core.Capturing.Capture.Element(_fixture.MainWindow).Bitmap;
            bmp.Save(shotPath, System.Drawing.Imaging.ImageFormat.Png);
        }
        catch (Exception ex) { shotPath = $"<screenshot failed: {ex.Message}>"; }

        // Dump ALL elements (not just Text) in Note.App's process across the whole
        // desktop tree, so we can see whether the flyout opened with content or empty.
        var desktopAll = automation.GetDesktop();
        var noteAll = desktopAll.FindAllDescendants(cf => cf.ByProcessId(notePid))
            .Take(120)
            .Select(e => $"  type={SafeType(e),-12} name='{Truncate(SafeName(e), 40)}' aid='{SafeAid(e)}' bounds={SafeBounds(e)}")
            .ToArray();

        throw new InvalidOperationException(
            $"Emoji picker did not show category '{categoryName}' within {timeout.TotalSeconds}s — flyout may not have opened.\n" +
            $"Screenshot: {shotPath}\n" +
            $"All Note.App UIA elements (first 120):\n" + string.Join("\n", noteAll));
    }

    private static string SafeAid(AutomationElement e)
    {
        try { return e.AutomationId ?? ""; } catch { return ""; }
    }
    private static string SafeName(AutomationElement e)
    {
        try { return e.Name ?? ""; } catch { return ""; }
    }
    private static string SafeType(AutomationElement e)
    {
        try { return e.ControlType.ToString(); } catch { return "?"; }
    }
    private static string SafeBounds(AutomationElement e)
    {
        try { return e.BoundingRectangle.ToString(); } catch { return "?"; }
    }

    private static string Truncate(string? s, int max)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = s.Replace("\r", "\\r").Replace("\n", "\\n");
        return s.Length <= max ? s : s.Substring(0, max - 1) + "…";
    }

    private void CollectVisibleCategories(FlaUI.UIA3.UIA3Automation automation, HashSet<string> seen)
    {
        var desktop = automation.GetDesktop();
        var notePid = _fixture.App.ProcessId;
        foreach (var name in ExpectedCategories)
        {
            if (seen.Contains(name)) continue;
            try
            {
                var tb = desktop.FindFirstDescendant(cf =>
                    cf.ByProcessId(notePid).And(cf.ByControlType(ControlType.Text)).And(cf.ByName(name)));
                if (tb is not null) seen.Add(name);
            }
            catch (System.Runtime.InteropServices.COMException) { /* transient UIA timeout */ }
        }
    }

    private void ScrollPickerToEnd(FlaUI.UIA3.UIA3Automation automation)
    {
        var desktop = automation.GetDesktop();
        var notePid = _fixture.App.ProcessId;
        AutomationElement? anyHeader = null;
        try
        {
            anyHeader = desktop.FindFirstDescendant(cf =>
                cf.ByProcessId(notePid).And(cf.ByControlType(ControlType.Text)).And(cf.ByName("Frequent")));
        }
        catch (System.Runtime.InteropServices.COMException) { return; }
        if (anyHeader is null) return;

        var node = anyHeader;
        while (node is not null && node.Patterns.Scroll.PatternOrDefault is null)
            node = node.Parent;

        var scroll = node?.Patterns.Scroll.PatternOrDefault;
        if (scroll is null) return;

        try { scroll.SetScrollPercent(-1, 100); } catch { /* some scrollables disallow horiz */ }
    }
}
