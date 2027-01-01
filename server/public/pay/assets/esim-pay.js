"use strict";
(() => {
  const page = document.querySelector("main");
  const words = JSON.parse(page.dataset.words || "{}");
  const message = document.getElementById("message");
  const base = location.pathname.replace(/\/return$/, "");
  const show = (text) => { if (message) { message.textContent = text; message.hidden = !text; } };

  // The server asks the payment provider. What this address says is not used.
  const complete = async () => {
    try {
      const response = await fetch(base + "/complete", { method: "POST" });
      if (!response.ok) { throw new Error(String(response.status)); }
      location.replace((await response.json()).location);
    } catch {
      show(words.retrying);
      setTimeout(complete, 5000);
    }
  };

  if (page.dataset.mode === "return") {
    // The provider adds the payment's own secret to the address. It is not needed, so do not keep it.
    history.replaceState(null, "", location.pathname);
    complete();
  } else if (page.dataset.mode === "form") {
    const button = document.getElementById("submit");
    if (typeof Stripe === "undefined") { show(words.notLoaded); return; }
    const stripe = Stripe(page.dataset.key, { locale: page.dataset.locale });
    const elements = stripe.elements({ clientSecret: page.dataset.secret });
    const element = elements.create("payment");
    element.on("ready", () => { button.disabled = false; });
    element.on("loaderror", () => show(words.notLoaded));
    element.mount("#payment-element");
    document.getElementById("payment-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (button.disabled) { return; }
      button.disabled = true;
      show("");
      // Goes to the return page unless something has to be put right first.
      const { error } = await stripe.confirmPayment({ elements, confirmParams: { return_url: location.origin + base + "/return" } });
      // Paid in another tab, or ended meanwhile: the server knows.
      if (error.type === "invalid_request_error") { complete(); return; }
      show(error.message);
      button.disabled = false;
    });
  }
})();
