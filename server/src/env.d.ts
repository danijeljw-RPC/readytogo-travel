/** Secrets the API can run without. The required ones are in wrangler.jsonc. */
interface Env {
  /** Still opens held payment details and guest links while DATA_KEY is being changed. */
  PREVIOUS_DATA_KEY?: string;
  LITEAPI_WEBHOOK_SECRET?: string;
  /** Still accepted while the current one is being changed. */
  LITEAPI_WEBHOOK_PREVIOUS_SECRET?: string;
  /** Once Nuitée signs its events. From then on, unsigned ones are refused. */
  LITEAPI_WEBHOOK_SIGNING_SECRET?: string;
  /** Still accepted while the current one is being changed. */
  LITEAPI_WEBHOOK_PREVIOUS_SIGNING_SECRET?: string;
  DUFFEL_WEBHOOK_SECRET?: string;
  /** Without it, the eSIM catalogue cannot be read from eSIM Go. */
  ESIM_GO_API_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PUBLISHABLE_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Still accepted while the secret is being changed. */
  STRIPE_WEBHOOK_PREVIOUS_SECRET?: string;
}
