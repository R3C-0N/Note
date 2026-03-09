using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Note.Core.Services;
using Note.Core.ViewModels;
using Note.Data;
using Note.Data.Repositories;
using System;
using Note.App.Services;

// To learn more about WinUI, the WinUI project structure,
// and more about our project templates, see: http://aka.ms/winui-project-info.

namespace Note.App
{
    /// <summary>
    /// Provides application-specific behavior to supplement the default Application class.
    /// </summary>
    public partial class App
    {
        private Window? window;
        public IServiceProvider Services { get; }
        public new static App Current => (App)Application.Current;

        /// <summary>
        /// Initializes the singleton application object.  This is the first line of authored code
        /// executed, and as such is the logical equivalent of main() or WinMain().
        /// </summary>
        public App()
        {
            Services = ConfigureServices();
            InitializeComponent();
        }

        /// <summary>
        /// Invoked when the application is launched.
        /// </summary>
        /// <param name="args">Details about the launch request and process.</param>
        protected override void OnLaunched(LaunchActivatedEventArgs args)
        {
            window = new MainWindow();
            window.Activate();

            // Apply saved theme
            var settings = Services.GetService<ISettingsService>()!;
            if (window.Content is FrameworkElement root)
            {
                root.RequestedTheme = settings.Theme switch
                {
                    1 => ElementTheme.Light,
                    2 => ElementTheme.Dark,
                    _ => ElementTheme.Default
                };
            }
        }

        private static IServiceProvider ConfigureServices()
        {
            ServiceCollection services = new ServiceCollection();

            services.AddTransient<ShellViewModel>();
            services.AddTransient<EditorViewModel>();
            services.AddTransient<PageTreeViewModel>();
            services.AddSingleton<IPageService, PageService>();
            services.AddSingleton<IMarkdownService, MarkdownService>();
            services.AddSingleton<IMarkdownFormattingService, MarkdownFormattingService>();
            services.AddSingleton<IPageRepository, PageRepository>();
            services.AddSingleton<IWorkspaceService, WorkspaceService>();
            services.AddSingleton<IWorkspaceRepository, WorkspaceRepository>();
            services.AddTransient<NoteDbContext>(DbContextFactory.Create);
            services.AddSingleton<ISettingsService, LocalSettingsService>();
            services.AddSingleton<SettingsViewModel>();

            return services.BuildServiceProvider();
        }
    }
}
