"use strict";
(() => {
  const page = document.querySelector("main");
  const words = JSON.parse(page.dataset.words || "{}");
  const message = document.getElementById("message");
  const base = location.pathname.replace(/\/return$/, "");

  const show = (text) => { if (message) { message.textContent = text; message.hidden = false; } };

  // One request finishes the payment and booking. The server does this once however often it is asked.
  const complete = (confirmed) => finish("/complete" + (confirmed ? "?confirmed=true" : ""));
  const finish = async (path) => {
    try {
      const response = await fetch(base + path, { method: "POST" });
      if (!response.ok) { throw new Error(String(response.status)); }
      const result = await response.json();
      location.replace(result.location);
    } catch {
      show(words.retrying);
      setTimeout(() => finish(path), 5000);
    }
  };

  const cancel = document.getElementById("cancel");
  cancel?.addEventListener("click", () => { cancel.disabled = true; finish("/cancel"); });

  if (page.dataset.mode === "return") {
    // The payment form adds its own reference to the address. It is not needed, so do not keep it.
    history.replaceState(null, "", location.pathname);
    complete(false);
  } else if (page.dataset.mode === "confirm") {
    const button = document.getElementById("confirm");
    button.addEventListener("click", () => { button.disabled = true; show(words.confirming + "…"); complete(true); });
  } else if (page.dataset.mode === "form") {
    const form = new LiteAPIPayment({
      publicKey: page.dataset.formEnvironment,
      targetElement: "#payment-form",
      secretKey: page.dataset.secret,
      returnUrl: location.origin + base + "/return",
      amount: Number(page.dataset.amount),
      currency: page.dataset.currency,
      submitButton: { text: words.pay },
      options: { business: { name: "Ready To Go Travel" } },
    });
    form.handlePayment();
    // Seats or bags may be changed in another window. This form is then for a total that nobody wants any more.
    const look = async () => {
      if (document.hidden) { return; }
      try {
        const response = await fetch(base + "/standing");
        if (response.ok && !(await response.json()).isCurrent) { location.reload(); }
      } catch { /* It is asked again. */ }
    };
    document.addEventListener("visibilitychange", look);
    setInterval(look, 20000);
    setTimeout(() => {
      if (!document.querySelector("#payment-form form")) {
        show(words.notLoaded);
      }
    }, 12000);
  }
})();
