"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  // Browsers never send what follows the "#", so the link stays out of server logs.
  const token = location.hash.slice(1);
  const address = "/api/v1/support/guest/ticket";
  const names = { Guest: "You", Customer: "You", Support: "Ready To Go Travel", System: "Update" };
  const statuses = {
    New: "We will email you when we reply.", WaitingOnSupport: "We will email you when we reply.",
    WaitingOnCustomer: "We are waiting for your answer.", Closed: "This request is closed.",
  };
  const time = new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeStyle: "short" });

  const call = (path, options = {}) =>
    fetch(address + path, { ...options, headers: { ...options.headers, authorization: "Bearer " + token }, cache: "no-store" });

  const stop = (title, text) => {
    $("problem-title").textContent = title;
    $("problem-text").textContent = text;
    $("problem").hidden = false;
    $("ticket").hidden = true;
  };
  const linkFailed = () => stop("This link does not work", "It may have been replaced or be more than 30 days old. Use the newest email from us.");

  const paragraph = (className, text) => {
    const element = document.createElement("p");
    element.className = className;
    element.textContent = text;
    return element;
  };
  // An address is only a link when what it shows is where it leads.
  const withLinks = (element) => {
    const parts = element.textContent.split(/(\bhttps?:\/\/[\x21-\x7e]+)/i);
    element.replaceChildren(...parts.flatMap((part, index) => {
      const address = part.replace(/[.,;:!?]+$/, "");
      const host = /^https?:\/\/([^/?#:]*)/i.exec(address);
      if (index % 2 === 0 || !URL.canParse(address) || host[1].toLowerCase() !== new URL(address).hostname || new URL(address).username) return [part];
      const link = document.createElement("a");
      Object.assign(link, { href: address, textContent: address, target: "_blank", rel: "noopener noreferrer nofollow" });
      return [link, part.slice(address.length)];
    }));
    return element;
  };
  const show = (ticket) => {
    $("status").textContent = ticket.lockedAt ? "This request is locked." : statuses[ticket.status];
    $("reply").hidden = !!ticket.lockedAt;
    $("messages").replaceChildren(...ticket.messages.map((message) => {
      const article = document.createElement("article");
      article.className = message.authorType.toLowerCase();
      article.append(paragraph("meta", names[message.authorType] + ", " + time.format(new Date(message.createdAt))), withLinks(paragraph("body", message.body)));
      return article;
    }));
    $("ticket").hidden = false;
  };

  const open = async () => {
    if (!token) return linkFailed();
    try {
      const response = await call("");
      if (response.status === 401) return linkFailed();
      if (!response.ok) throw new Error(String(response.status));
      show(await response.json());
    } catch {
      stop("We can't open your request just now", "Check your connection, wait a minute, then reload this page.");
    }
  };

  $("reply").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.target.querySelector("button");
    const result = $("result");
    const tell = (text, className) => { result.textContent = text; result.className = className; result.hidden = false; };
    const body = $("body").value;
    if (!body.trim()) return tell("Write a message first.", "error");
    button.disabled = true;
    try {
      const response = await call("/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body }) });
      if (response.status === 401) return linkFailed();
      if (response.status === 409) return tell("This request is locked. Your message was not sent.", "error");
      if (!response.ok) throw new Error(String(response.status));
      show(await response.json());
      $("body").value = "";
      tell("Your message is sent.", "");
    } catch {
      tell("Your message was not sent. Wait a minute, then try again.", "error");
    } finally {
      button.disabled = false;
    }
  });
  addEventListener("hashchange", () => location.reload());
  open();
})();
