/** Someone else changed the checkout after it was read. Read it again before deciding anything. */
export class StaleCheckout extends Error {}
