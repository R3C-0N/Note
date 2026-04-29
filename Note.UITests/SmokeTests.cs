using Xunit;

namespace Note.UITests;

[Collection("UI")]
public class SmokeTests
{
    private readonly AppFixture _fixture;

    public SmokeTests(AppFixture fixture) => _fixture = fixture;

    [Fact]
    public void MainWindow_Appears_With_Expected_Title()
    {
        var window = _fixture.MainWindow;
        Assert.NotNull(window);
        Assert.Equal("Note.App", window.Title);
    }
}
