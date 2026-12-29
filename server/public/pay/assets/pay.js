"use strict";
(() => {
  const page = document.querySelector("main");
  const message = document.getElementById("message");
  const base = location.pathname.replace(/\/return$/, "");

  const show = (text) => { if (message) { message.textContent = text; message.hidden = false; } };

  // One request finishes the payment and booking. The server does this once however often it is asked.
  const complete = async (confirmed) => {
    try {
      const response = await fetch(base + "/complete" + (confirmed ? "?confirmed=true" : ""), { method: "POST" });
      if (!response.ok) { throw new Error(String(response.status)); }
      const result = await response.json();
      location.replace(result.location);
    } catch {
      show("We could not check your booking just now. Your payment is safe. Trying again in a moment.");
      setTimeout(() => complete(confirmed), 5000);
    }
  };

  if (page.dataset.mode === "return") {
    // The payment form adds its own reference to the address. It is not needed, so do not keep it.
    history.replaceState(null, "", location.pathname);
    complete(false);
  } else if (page.dataset.mode === "confirm") {
    const button = document.getElementById("confirm");
    button.addEventListener("click", () => { button.disabled = true; show("Confirming your booking…"); complete(true); });
  } else if (page.dataset.mode === "form") {
    const form = new LiteAPIPayment({
      publicKey: page.dataset.formEnvironment,
      targetElement: "#payment-form",
      secretKey: page.dataset.secret,
      returnUrl: location.origin + base + "/return",
      amount: Number(page.dataset.amount),
      currency: page.dataset.currency,
      submitButton: { text: "Pay " + page.dataset.total },
      options: { business: { name: "Ready To Go Travel" } },
    });
    form.handlePayment();
    setTimeout(() => {
      if (!document.querySelector("#payment-form form")) {
        show("The payment form did not load. Check your connection or ad blocker, then reload this page.");
      }
    }, 12000);
  }
})();
