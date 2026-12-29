# Local review stack only. Builds every .NET host once; CI and releases use each host's own Dockerfile.
FROM mcr.microsoft.com/dotnet/sdk:10.0.405 AS build
WORKDIR /src
COPY . .
RUN dotnet restore ReadyToGoTravel.slnx --locked-mode && dotnet tool restore
RUN dotnet build ReadyToGoTravel.slnx --configuration Release --no-restore
RUN for host in Api Web Worker FlightReconciliation.Worker; do \
      dotnet publish "src/ReadyToGoTravel.$host/ReadyToGoTravel.$host.csproj" \
        --configuration Release --no-build --output "/app/$host" || exit 1; \
    done

FROM build AS migrate
ENTRYPOINT ["sh", "deploy/local/migrate.sh"]

FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS host
COPY --from=build /app /app
RUN mkdir /keys && chown $APP_UID /keys
USER $APP_UID
