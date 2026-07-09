using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Note.Data;

namespace Note.Migrations;

public class DesignTimeDbContextFactory : IDesignTimeDbContextFactory<NoteDbContext>
{
    public NoteDbContext CreateDbContext(string[] args)
    {
        string dbPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "note.db");

        DbContextOptionsBuilder<NoteDbContext> optionsBuilder = new DbContextOptionsBuilder<NoteDbContext>();
        optionsBuilder.UseSqlite(
            $"Data Source={dbPath}", 
            builder => builder.MigrationsAssembly(typeof(DesignTimeDbContextFactory).Assembly)
        );

        return new NoteDbContext(optionsBuilder.Options);
    }
}
