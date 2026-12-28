(() => {
  const root = document.documentElement;
  root.classList.add("js");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

  for (const el of document.querySelectorAll("[data-year]")) el.textContent = new Date().getFullYear();

  // Mobile menu
  const menuButton = document.querySelector(".menu-button");
  const nav = document.querySelector(".nav");
  if (menuButton && nav) {
    const setOpen = (open) => {
      menuButton.setAttribute("aria-expanded", String(open));
      nav.classList.toggle("is-open", open);
    };
    menuButton.addEventListener("click", () => setOpen(menuButton.getAttribute("aria-expanded") !== "true"));
    nav.addEventListener("click", (event) => { if (event.target.closest("a")) setOpen(false); });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && menuButton.getAttribute("aria-expanded") === "true") {
        setOpen(false);
        menuButton.focus();
      }
    });
  }

  // Stop or start the moving drawings. Each SVG holds still when loaded with #still.
  const toggle = document.querySelector(".motion-toggle");
  let stopped = false;
  try { stopped = localStorage.getItem("rtgt-motion") === "off"; } catch { /* storage unavailable */ }
  const applyMotion = () => {
    for (const img of document.querySelectorAll("img[data-moves]")) {
      const base = img.getAttribute("src").split("#")[0];
      const next = stopped ? `${base}#still` : base;
      if (img.getAttribute("src") !== next) img.setAttribute("src", next);
    }
    if (toggle) toggle.textContent = stopped ? "Play animations" : "Stop animations";
  };
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener("click", () => {
      stopped = !stopped;
      try { localStorage.setItem("rtgt-motion", stopped ? "off" : "on"); } catch { /* storage unavailable */ }
      applyMotion();
      placePlane();
    });
  }

  // Drawings below the fold settle in once
  if (!stopped && !reduced.matches && "IntersectionObserver" in window) {
    const seen = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-in");
        seen.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -8% 0px" });
    for (const el of document.querySelectorAll("[data-reveal]")) {
      if (el.getBoundingClientRect().top < window.innerHeight) continue;
      el.classList.add("will-reveal");
      seen.observe(el);
    }
  }

  // How it works: the plane follows the reader down the route
  const route = document.querySelector(".route");
  const plane = document.querySelector(".route-plane");
  let queued = false;
  function placePlane() {
    queued = false;
    if (!route || !plane) return;
    if (stopped || reduced.matches) { plane.style.display = "none"; return; }
    plane.style.display = "";
    const box = route.getBoundingClientRect();
    const travel = Math.min(Math.max(window.innerHeight * 0.55 - box.top, 90), box.height - 60);
    plane.style.translate = `0 ${Math.round(travel)}px`;
  }
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(placePlane); } };
  if (route && plane) {
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
  }
  reduced.addEventListener?.("change", placePlane);
  applyMotion();
  placePlane();

  // Launch signup
  for (const form of document.querySelectorAll("form.signup")) {
    const email = form.elements.namedItem("email");
    const company = form.elements.namedItem("company");
    const button = form.querySelector("button[type=submit]");
    const note = form.querySelector(".form-note");
    const label = button.textContent;
    form.noValidate = true;

    const say = (message, kind, invalid = false) => {
      note.textContent = message;
      note.className = `form-note ${kind}`;
      if (invalid) email.setAttribute("aria-invalid", "true");
      else email.removeAttribute("aria-invalid");
    };

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!email.validity.valid) {
        say("Enter a valid email address.", "error", true);
        email.focus();
        return;
      }
      button.disabled = true;
      button.textContent = "Saving…";
      note.textContent = "";
      try {
        const response = await fetch("/api/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({ email: email.value.trim(), company: company.value, site: form.dataset.site }),
        });
        let payload = {};
        try { payload = await response.json(); } catch { /* not JSON */ }
        if (!response.ok) throw new Error(payload.message || "Could not save your email. Please try again later.");
        form.reset();
        say(payload.message || "You’re on the list. We’ll let you know when we launch.", "ok");
      } catch (error) {
        const offline = error instanceof TypeError;
        say(offline ? "Could not reach the signup service. Check your connection and try again." : error.message, "error");
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });
  }
})();
