import { deliverBookingChanges } from "./booking/change-messages.ts";
import { checkBookings } from "./booking/checks.ts";
import { sweepCheckouts } from "./booking/sweep.ts";
import type { Services } from "./lib/api.ts";
import { deliverSupportMessages } from "./support/notifications.ts";
import { processEvents } from "./webhooks/inbox.ts";

export type JobServices = Omit<Services, "authenticate" | "allow">;

/** Everything that runs each minute. Runs may overlap: claimed work is never handed out twice. */
const jobs: [name: string, run: (services: JobServices) => Promise<void>][] = [
  ["webhook events", processEvents],
  ["checkout sweep", sweepCheckouts],
  ["booking checks", checkBookings],
  ["booking change messages", deliverBookingChanges],
  ["support messages", deliverSupportMessages],
];

export async function runJobs(services: JobServices): Promise<void> {
  for (const [job, run] of jobs) {
    // One job failing must not stop the others.
    await run(services).catch((error: unknown) =>
      console.error(JSON.stringify({ message: "background job failed", job, error: String(error) })));
  }
}
