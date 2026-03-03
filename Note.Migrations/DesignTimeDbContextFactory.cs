using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Note.Data;

namespace Note.Migrations;

public class DesignTimeDbContextFactory : IDesignTimeDbContextFactory<NoteDbContext>
{
    public NoteDbContext CreateDbContext(string[] args)
    {
        var dbPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "note.db");

        var optionsBuilder = new DbContextOptionsBuilder<NoteDbContext>();
        optionsBuilder.UseSqlite(
            $"Data Source={dbPath}", 
            builder => builder.MigrationsAssembly(typeof(DesignTimeDbContextFactory).Assembly)
        );

        return new NoteDbContext(optionsBuilder.Options);
    }
}
