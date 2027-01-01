import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connectSuppliers } from "../src/suppliers/index.ts";

export const recording = (name: string): string => readFileSync(join(import.meta.dirname, "recordings", `${name}.json`), "utf8");

export const duffelOffer = {
  id: "off_example", total_amount: "119.36", tax_amount: "25.23", total_currency: "AUD", expires_at: "2026-12-28T08:30:00.123456Z",
  passenger_identity_documents_required: false, passengers: [{ id: "pas_example", type: "adult" }],
  conditions: { refund_before_departure: { allowed: false }, change_before_departure: { allowed: true } },
  slices: [{
    fare_brand_name: "Basic",
    segments: [{
      origin: { iata_code: "SYD", time_zone: "Australia/Sydney" }, destination: { iata_code: "AVV", time_zone: "Australia/Melbourne" },
      departing_at: "2027-02-11T08:10:00", arriving_at: "2027-02-11T09:40:00",
      marketing_carrier: { iata_code: "ZZ", name: "Duffel Airways" }, operating_carrier: { iata_code: "ZZ" },
      marketing_carrier_flight_number: "0605", passengers: [{ baggages: [{ type: "checked", quantity: 1 }] }],
    }],
  }],
};

export const duffelOrder = {
  id: "ord_example", booking_reference: "RZPNX8", total_amount: "119.36", total_currency: "AUD", slices: duffelOffer.slices,
};

/** Answers supplier calls by method and path. A call nobody expected gets a 404. */
export class SupplierStub {
  readonly calls: { route: string; body: any; url: string; headers: Headers }[] = [];
  private readonly routes = new Map<string, () => Response | Promise<Response>>();
  /** What the payment processor reports for every payment. */
  paymentStatus = "succeeded";
  paidAmount: number | null = null;

  constructor() {
    this.reply("POST /v3.0/hotels/rates", recording("hotel-rates"));
    this.reply("POST /v3.0/flights/rates", recording("flight-rates"));
    this.reply("GET /v3.0/data/flights/airports/iatas/SYD", { data: [{ iata: "SYD", name: "Sydney", tz: "Australia/Sydney" }] });
    this.reply("GET /v3.0/data/flights/airports/iatas/AVV", { data: [{ iata: "AVV", name: "Avalon", tz: "Australia/Melbourne" }] });
    this.reply("POST /v3.0/rates/prebook", recording("hotel-prebook"));
    this.reply("POST /v3.0/rates/book", recording("hotel-booking"));
    this.routes.set("GET /v3.0/bookings/hotel-booking-1", () => {
      const { data } = JSON.parse(recording("hotel-booking"));
      const lookup = this.last("GET /v3.0/bookings");
      const clientReference = lookup ? new URL(lookup.url).searchParams.get("clientReference") : this.last("POST /v3.0/rates/book")?.body.clientReference;
      return Response.json({ data: { ...data, clientReference } });
    });
    this.reply("GET /v3.0/data/hotel", recording("hotel-details"));
    // Unless a test says otherwise, a flight is still what the search found.
    this.routes.set("POST /v3.0/flights/verify", async () => {
      const { data } = await (await this.routes.get("POST /v3.0/flights/rates")!()).json() as any;
      const { offerId } = this.last("POST /v3.0/flights/verify").body;
      const found = data.flatMap((group: any) => group.journeys).find(({ cheapestOffer }: any) => cheapestOffer.offerId === offerId);
      const { offerId: _, ...offer } = found.cheapestOffer;
      return Response.json({ data: [{ journey: { ...offer, segments: found.segments } }] });
    });
    this.reply("POST /v3.0/flights/prebooks", recording("flight-prebook"));
    this.reply("POST /v3.0/flights/bookings/", recording("flight-booking"));
    this.reply("GET /v3.0/flights/bookings/flight-booking-1", recording("flight-booking"));
    this.reply("POST /config", { provider: { origin: "stripe" }, publicKey: "pk_test_example" });
    for (const [id, amount] of [["pi_test1", 73481], ["pi_test2", 11936]] as const) {
      this.routes.set(`GET /v1/payment_intents/${id}`, () =>
        Response.json({ status: this.paymentStatus, currency: "aud", amount: this.paidAmount ?? amount }));
    }
    this.reply("POST /air/offer_requests", { data: { offers: [duffelOffer] } });
    this.reply("GET /air/offers/off_example", { data: duffelOffer });
    this.reply("POST /air/orders", { data: duffelOrder });
    this.reply("GET /air/orders/ord_example", { data: duffelOrder });
  }

  reply(route: string, body: unknown, status = 200) {
    const content = typeof body === "string" ? body : JSON.stringify(body);
    this.routes.set(route, () => new Response(status === 204 ? null : content, { status }));
  }
  /** Does something while the supplier is still answering. */
  answer(route: string, reply: () => Promise<Response>) {
    this.routes.set(route, reply);
  }
  fail(route: string) {
    this.routes.set(route, () => { throw new TypeError("connection reset"); });
  }
  count = (route: string) => this.calls.filter((call) => call.route === route).length;
  last = (route: string) => this.calls.findLast((call) => call.route === route)!;

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const { pathname, search } = new URL(url);
    const route = `${init.method} ${pathname}`;
    this.calls.push({ route, url, headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body as string) : undefined });
    // A route with a query answers only that query, for supplier lists that come in pages.
    return (this.routes.get(route + search) ?? this.routes.get(route))?.() ?? new Response(JSON.stringify({ error: { code: 404, description: `no stub for ${route}` } }), { status: 404 });
  };

  suppliers = (use: { liteApi?: boolean; duffel?: boolean; sellsDuffel?: boolean } = { liteApi: true }) => connectSuppliers(
    { liteApi: use.liteApi ? "sand_test" : undefined, duffel: use.duffel ? "duffel_test_example" : undefined, sellsDuffel: use.duffel && use.sellsDuffel !== false }, new Map(), this.fetch);
}
