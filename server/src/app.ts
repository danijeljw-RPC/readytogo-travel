import { Hono } from "hono";
import { payPages } from "./booking/pay-pages.ts";
import { checkoutRoutes, staffBookingRoutes } from "./booking/routes.ts";
import { consumerRoutes } from "./consumer/routes.ts";
import { loyaltyRoutes } from "./loyalty/routes.ts";
import { staffEsimRoutes } from "./esim/routes.ts";
import { esimPayPages } from "./esim/pay-pages.ts";
import { myEsimRoutes } from "./esim/mine.ts";
import { esimRoutes } from "./esim/shop-routes.ts";
import { type AppEnv, type LimitName, limited, type Services } from "./lib/api.ts";
import { uuidv7 } from "./lib/ids.ts";
import { Problem, problemResponse, requestFailed } from "./lib/problem.ts";
import { retentionRoutes } from "./retention/routes.ts";
import { arePointsUsable } from "./rewards/checkout-points.ts";
import { arePayoutsOpen } from "./rewards/payouts.ts";
import { rewardsRoutes } from "./rewards/routes.ts";
import { canAsk, canSearch } from "./search/capabilities.ts";
import { searchRoutes } from "./search/routes.ts";
import { LITEAPI } from "./suppliers/liteapi.ts";
import { hasFeature, sellingNow } from "./search/selling.ts";
import { supportRoutes } from "./support/routes.ts";
import { webhookRoutes } from "./webhooks/routes.ts";

/** Each area has its own allowance; everything else shares the general one. Null means the area's own routes set theirs. */
const areaLimits: Record<string, LimitName | null> = { search: "SEARCH", checkouts: "CHECKOUT", staff: "SUPPORT", support: null };

const correlationPattern = /^[!-~]{1,128}$/;

export const createApp = (services: Services) => {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const requested = c.req.header("x-correlation-id") ?? "";
    const correlationId = correlationPattern.test(requested) ? requested : uuidv7(new Date()).replaceAll("-", "");
    c.set("correlationId", correlationId);
    c.set("services", services);
    c.set("principal", null);
    await next();
    c.res.headers.set("x-correlation-id", correlationId);
  });

  app.onError((error, c) => {
    const correlationId = c.get("correlationId");
    if (error instanceof Problem) return problemResponse(error, correlationId);
    console.error(JSON.stringify({ message: "request failed", correlationId, error: error.message, stack: error.stack }));
    return problemResponse(requestFailed(500), correlationId);
  });
  app.notFound((c) => problemResponse(new Problem(404, "route_not_found", "Route not found"), c.get("correlationId")));

  app.get("/health/live", (c) => c.text("Healthy"));
  app.get("/health/ready", async (c) => {
    try {
      await services.db.query("select 1");
      return c.text("Healthy");
    } catch {
      return c.text("Unhealthy", 503);
    }
  });

  // Suppliers prove who they are with a secret or signature, not by signing in.
  app.route("/api/v1/webhooks", webhookRoutes);

  const api = new Hono<AppEnv>();
  api.use(async (c, next) => {
    c.set("principal", await services.authenticate(c.req.raw.headers));
    await next();
  });
  api.use((c, next) => {
    const limit = areaLimits[c.req.path.split("/")[3] ?? ""];
    return limit === null ? next() : limited(limit ?? "PUBLIC_API")(c, next);
  });
  api.get("/platform", async (c) => {
    const selling = await sellingNow(services.db, services.suppliers);
    const { environment, capabilities } = selling;
    return c.json({
      product: "readytogo.travel", shortcode: "RTGT", apiVersion: "v1", registrationOpen: services.registrationOpen, couponsEnabled: services.couponsEnabled,
      rewardsEnabled: services.rewardsEnabled, payoutsEnabled: arePayoutsOpen(services), pointsAtCheckoutEnabled: arePointsUsable(services), esimsEnabled: services.esimsEnabled,
      esimCruisesEnabled: services.esimsEnabled && services.esimCruisesEnabled, esimTopUpsEnabled: services.esimsEnabled && services.esimTopUpsEnabled,
      hotelsEnabled: canSearch(capabilities, environment, "AU", "HotelSearch"), flightsEnabled: canSearch(capabilities, environment, "AU", "FlightSearch"),
      experiencesEnabled: canSearch(capabilities, environment, "AU", "ExperienceSearch"),
      flightDatesEnabled: canAsk(capabilities, LITEAPI, environment, "AU", "FlightSearch") && hasFeature(selling, "FlexibleDates", LITEAPI, "AU"),
    });
  });
  api.route("/", consumerRoutes);
  api.route("/", loyaltyRoutes);
  api.route("/me/rewards", rewardsRoutes);
  api.route("/search", searchRoutes);
  api.route("/checkouts", checkoutRoutes);
  api.route("/esims", myEsimRoutes);
  api.route("/esims", esimRoutes);
  api.route("/staff/esims", staffEsimRoutes);
  api.route("/staff", staffBookingRoutes);
  api.route("/support", supportRoutes);
  api.route("/retention", retentionRoutes);
  app.route("/api/v1", api);
  // Before the other, which takes any first word as its link.
  app.route("/pay/esims", esimPayPages);
  app.route("/pay", payPages);
  return app;
};
