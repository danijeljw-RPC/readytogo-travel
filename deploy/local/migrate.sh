#!/bin/sh
# Applies every module's checked-in migrations to the local database.
set -eu
for module in Consumer Booking Support Retention; do
  echo "Migrating $module"
  dotnet ef database update --no-build --configuration Release \
    --project "src/ReadyToGoTravel.$module/ReadyToGoTravel.$module.csproj" \
    --context "ReadyToGoTravel.$module.Persistence.${module}DbContext" \
    --connection "$DATABASE_CONNECTION"
done
