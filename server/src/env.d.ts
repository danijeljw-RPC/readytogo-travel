/** Secrets the API can run without. The required ones are in wrangler.jsonc. */
interface Env {
  /** Still opens held payment details and guest links while DATA_KEY is being changed. */
  PREVIOUS_DATA_KEY?: string;
  LITEAPI_WEBHOOK_SECRET?: string;
  /** Still accepted while the current one is being changed. */
  LITEAPI_WEBHOOK_PREVIOUS_SECRET?: string;
  DUFFEL_WEBHOOK_SECRET?: string;
}
