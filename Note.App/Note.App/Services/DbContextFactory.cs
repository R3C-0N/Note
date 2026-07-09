using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Note.Data;
using System;
using System.IO;

namespace Note.App.Services;

internal class DbContextFactory
{
    public static NoteDbContext Create(IServiceProvider arg)
    {
        NoteDbContext context = new NoteDbContext(new DbContextOptionsBuilder<NoteDbContext>()
            .UseSqlite($"Data Source={Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "note.db")}", SqliteOptionsAction)
            .Options);

        context.Database.Migrate();

        return context;
    }

    private static void SqliteOptionsAction(SqliteDbContextOptionsBuilder builder)
    {
        builder.MigrationsAssembly(typeof(Migrations.DesignTimeDbContextFactory).Assembly);
    }
}