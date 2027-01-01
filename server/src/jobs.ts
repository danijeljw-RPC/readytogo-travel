import { checkBookings } from "./booking/checks.ts";
import { deliverCustomerMessages } from "./booking/customer-messages.ts";
import { findLostOrders } from "./booking/lost-orders.ts";
import { followUpLaterExtras } from "./booking/later-extras.ts";
import { sendGuestNames } from "./booking/guest-names.ts";
import { sendStayRequests } from "./booking/stay-requests.ts";
import { sweepCheckouts } from "./booking/sweep.ts";
import { followUpCancellations } from "./booking/unfinished-cancellations.ts";
import { awardEsims } from "./esim/awards.ts";
import { deliverEsims } from "./esim/deliveries.ts";
import { readBalance } from "./esim/funds.ts";
import { runImports } from "./esim/imports.ts";
import { readMovements } from "./esim/movements.ts";
import { expireOrders } from "./esim/orders.ts";
import { processPaymentEvents, readPaymentEvents } from "./esim/payment-events.ts";
import { forgetClaims } from "./esim/claims.ts";
import { sendRefunds } from "./esim/refunds.ts";
import { sendUsageAlerts } from "./esim/usage.ts";
import { forgetUnmet } from "./esim/unmet.ts";
import { findUnknownOrders } from "./esim/unknown-orders.ts";
import { sealPreferencesAgain } from "./consumer/preferences.ts";
import { sealMembershipsAgain } from "./loyalty/memberships.ts";
import { readCommissionReports } from "./margin/commission-reports.ts";
import type { Services } from "./lib/api.ts";
import { checkAwards } from "./rewards/check.ts";
import { awardPoints, settlePoints } from "./rewards/earn.ts";
import { forgetCodes } from "./rewards/payouts.ts";
import { sweepHotelLibrary } from "./search/hotel-library.ts";
import { sweepRedemptions } from "./rewards/redemptions.ts";
import { tellOfTerms } from "./rewards/terms-news.ts";
import { alertStaff } from "./support/alerts.ts";
import { deliverSupportMessages } from "./support/notifications.ts";
import { processEvents } from "./webhooks/inbox.ts";

export type JobServices = Omit<Services, "authenticate" | "allow">;

/** Everything that runs each minute. Runs may overlap: claimed work is never handed out twice. */
const jobs: [name: string, run: (services: JobServices) => Promise<void>][] = [
  ["webhook events", processEvents],
  ["checkout sweep", sweepCheckouts],
  ["old hotel details", sweepHotelLibrary],
  ["points used", sweepRedemptions],
  ["lost orders", findLostOrders],
  ["booking checks", checkBookings],
  ["seats and bags after ticketing", followUpLaterExtras],
  ["requests to hotels", sendStayRequests],
  ["names for hotels", sendGuestNames],
  ["unfinished cancellations", followUpCancellations],
  ["points earned", awardPoints],
  ["points settled", settlePoints],
  ["points checked", checkAwards],
  ["payout codes", forgetCodes],
  ["membership numbers", sealMembershipsAgain],
  ["travel preferences", sealPreferencesAgain],
  ["points terms", tellOfTerms],
  ["eSIM reminders", sendUsageAlerts],
  ["customer messages", deliverCustomerMessages],
  ["support messages", deliverSupportMessages],
  ["staff alerts", alertStaff],
  ["commission reports", readCommissionReports],
  ["eSIM imports", runImports],
  ["eSIM payment events", readPaymentEvents],
  ["eSIM payments", (services) => processPaymentEvents(services)],
  ["eSIM orders", expireOrders],
  ["eSIM deliveries", (services) => deliverEsims(services)],
  ["eSIM refunds", (services) => sendRefunds(services)],
  ["eSIM links", forgetClaims],
  ["eSIM searches", forgetUnmet],
  ["eSIM money", readMovements],
  ["eSIM orders unknown to us", findUnknownOrders],
  ["eSIM points earned", (services) => awardEsims(services)],
  ["eSIM balance", (services) => readBalance(services)],
];

export async function runJobs(services: JobServices): Promise<void> {
  for (const [job, run] of jobs) {
    // One job failing must not stop the others.
    await run(services).catch((error: unknown) =>
      console.error(JSON.stringify({ message: "background job failed", job, error: String(error) })));
  }
}
