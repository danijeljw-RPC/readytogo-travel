using System.Diagnostics;
using System.Reflection;

namespace ReadyToGoTravel.Architecture.Tests;

public sealed class WorkerHostTests
{
    private static readonly string[] Arguments =
    [
        "--environment=Development",
        "--ConnectionStrings:Booking=Host=not-used",
    ];

    /// <summary>Runs each worker's real startup code until its services are built and checked, then stops it.</summary>
    [Theory]
    [InlineData("ReadyToGoTravel.Worker")]
    [InlineData("ReadyToGoTravel.FlightReconciliation.Worker")]
    public void WorkerCanBuildEveryServiceItRegisters(string assembly)
    {
        using var listener = new StopOnceBuilt();
        using var subscription = DiagnosticListener.AllListeners.Subscribe(listener);

        var stopped = Assert.Throws<TargetInvocationException>(() => Assembly.Load(assembly).EntryPoint!.Invoke(
            null,
            [Arguments]));

        Assert.IsType<HostWasBuiltException>(stopped.InnerException);
    }

    private sealed class HostWasBuiltException : Exception;

    private sealed class StopOnceBuilt : IObserver<DiagnosticListener>, IObserver<KeyValuePair<string, object?>>, IDisposable
    {
        private readonly int thread = Environment.CurrentManagedThreadId;
        private IDisposable? hosting;

        public void OnNext(DiagnosticListener value)
        {
            if (value.Name == "Microsoft.Extensions.Hosting" && Environment.CurrentManagedThreadId == thread)
            {
                hosting = value.Subscribe(this);
            }
        }

        public void OnNext(KeyValuePair<string, object?> value)
        {
            if (value.Key == "HostBuilt" && Environment.CurrentManagedThreadId == thread)
            {
                throw new HostWasBuiltException();
            }
        }

        public void OnCompleted()
        {
        }

        public void OnError(Exception error)
        {
        }

        public void Dispose() => hosting?.Dispose();
    }
}
