using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Xml.Linq;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Input;
using FlaUI.Core.Tools;
using FlaUI.Core.WindowsAPI;
using FlaUI.UIA3;

namespace Note.UITests;

public sealed class AppFixture : IDisposable
{
    public Application App { get; }
    public UIA3Automation Automation { get; }
    public Window MainWindow { get; }
    public string WorkspaceFolder { get; }
    public string PackageFamilyName { get; }

    public AppFixture()
    {
        WorkspaceFolder = @"D:\mmdedard\Documents\Temp\UITest";
        PrepareWorkspaceFolder(WorkspaceFolder);

        var (aumid, pfn) = ResolveAumid();
        PackageFamilyName = pfn;

        KillRunningInstances();
        ResetPackageSettings(pfn);

        Automation = new UIA3Automation();
        App = Application.LaunchStoreApp(aumid);

        MainWindow = App.GetMainWindow(Automation, TimeSpan.FromSeconds(30))
            ?? throw new InvalidOperationException("Note.App main window did not appear within 30s.");

        BringToForeground();
        EnsureWorkspaceConfigured();
    }

    /// <summary>
    /// Bring Note.App's main window to the foreground. Mouse clicks and synthetic
    /// keyboard input via SendInput target the foreground window, so this is
    /// required before any non-UIA input action.
    /// </summary>
    public void BringToForeground()
    {
        try
        {
            MainWindow.SetForeground();
            MainWindow.FocusNative();
        }
        catch { /* best-effort */ }
        Thread.Sleep(150);
    }

    private static void PrepareWorkspaceFolder(string folder)
    {
        // Reuse the same folder across runs but wipe per-workspace metadata so
        // the app starts from a known clean state each time.
        if (Directory.Exists(folder))
        {
            try { Directory.Delete(folder, recursive: true); } catch { /* best-effort */ }
        }
        Directory.CreateDirectory(folder);
    }

    private void EnsureWorkspaceConfigured()
    {
        // The first-run dialog appears every launch (workspace registration isn't
        // persisting on this machine), so we always drive it. Skip the system
        // folder-picker entirely: type the path straight into FolderPathBox.
        var nameBoxEl = Retry.WhileNull(
            () => MainWindow.FindFirstDescendant(cf => cf.ByAutomationId("WorkspaceNameBox")),
            timeout: TimeSpan.FromSeconds(15),
            interval: TimeSpan.FromMilliseconds(250)
        ).Result
            ?? throw new InvalidOperationException(
                "WorkspaceNameBox not found within 15s — first-run dialog did not appear as expected.");

        var nameBox = nameBoxEl.AsTextBox();
        nameBox.Focus();
        nameBox.Text = "UITests";
        Wait.UntilInputIsProcessed();

        var folderBoxEl = MainWindow.FindFirstDescendant(cf => cf.ByAutomationId("FolderPathBox"))
            ?? throw new InvalidOperationException("FolderPathBox not found on workspace dialog.");
        var folderBox = folderBoxEl.AsTextBox();
        folderBox.Focus();
        folderBox.Text = WorkspaceFolder;
        Wait.UntilInputIsProcessed();

        var createBtn = Retry.WhileNull(
            () => MainWindow.FindFirstDescendant(cf =>
                cf.ByControlType(ControlType.Button).And(cf.ByName("Create"))),
            timeout: TimeSpan.FromSeconds(5)
        ).Result?.AsButton()
            ?? throw new InvalidOperationException("Create button not found on workspace dialog.");
        createBtn.Invoke();

        Retry.WhileTrue(
            () => MainWindow.FindFirstDescendant(cf => cf.ByAutomationId("WorkspaceNameBox")) is not null,
            timeout: TimeSpan.FromSeconds(10));
    }

    private static (string Aumid, string Pfn) ResolveAumid()
    {
        var repoRoot = FindRepoRoot();
        var manifestPath = Path.Combine(repoRoot, "Note.App", "Note.App (Package)", "Package.appxmanifest");
        if (!File.Exists(manifestPath))
            throw new FileNotFoundException("Package.appxmanifest not found.", manifestPath);

        var doc = XDocument.Load(manifestPath);
        XNamespace foundation = "http://schemas.microsoft.com/appx/manifest/foundation/windows10";

        var identityName = doc.Root?.Element(foundation + "Identity")?.Attribute("Name")?.Value
            ?? throw new InvalidOperationException("Package Identity.Name missing from manifest.");
        var appId = doc.Root?.Element(foundation + "Applications")?.Element(foundation + "Application")?.Attribute("Id")?.Value
            ?? throw new InvalidOperationException("Application Id missing from manifest.");

        var pfn = GetPackageFamilyName(identityName)
            ?? throw new InvalidOperationException(
                $"Package '{identityName}' is not registered. Deploy 'Note.App (Package)' from Visual Studio " +
                "(or build the .wapproj with the Deploy target) before running UI tests.");

        return ($"{pfn}!{appId}", pfn);
    }

    private static string? GetPackageFamilyName(string identityName)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "powershell.exe",
            Arguments = $"-NoProfile -Command \"(Get-AppxPackage -Name '{identityName}').PackageFamilyName\"",
            RedirectStandardOutput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        using var proc = Process.Start(psi)!;
        var output = proc.StandardOutput.ReadToEnd().Trim();
        proc.WaitForExit();
        return string.IsNullOrWhiteSpace(output) ? null : output;
    }

    private static void KillRunningInstances()
    {
        foreach (var p in Process.GetProcessesByName("Note.App"))
        {
            try { p.Kill(); p.WaitForExit(2000); } catch { /* best-effort */ }
            p.Dispose();
        }
    }

    private static void ResetPackageSettings(string pfn)
    {
        var settingsDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Packages", pfn, "Settings");
        if (!Directory.Exists(settingsDir)) return;
        foreach (var f in Directory.EnumerateFiles(settingsDir))
        {
            try { File.Delete(f); } catch { /* best-effort */ }
        }
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "NoteApp.slnx")))
                return dir.FullName;
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("NoteApp.slnx not found above test output directory.");
    }

    public void Dispose()
    {
        try { App.Close(); } catch { /* best-effort */ }
        try { if (!App.HasExited) App.Kill(); } catch { /* best-effort */ }
        Automation.Dispose();
        App.Dispose();
    }
}
