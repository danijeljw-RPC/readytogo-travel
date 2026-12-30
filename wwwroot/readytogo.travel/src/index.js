const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

/** One of our own pages, with another status. */
const page = async (env, request, path, status = 200, change = (html) => html) => {
  const found = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
  return new Response(change(await found.text()), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
};

/** The link in a launch email. Opening it changes nothing, because mail scanners open links. A mail app's own unsubscribe button posts here too. */
const unsubscribe = async (request, env) => {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!/^[0-9a-f]{32}$/.test(token)) return page(env, request, "/404", 404);
  if (request.method === "GET" || request.method === "HEAD") return page(env, request, "/unsubscribe/");
  if (request.method !== "POST") return json({ message: "Method not allowed." }, 405);
  try {
    // An address that is already gone gets the same answer.
    await env.DB.prepare("DELETE FROM launch_signups WHERE email = (SELECT email FROM launch_signups WHERE unsubscribe_token = ?)").bind(token).run();
    return page(env, request, "/unsubscribe/done/");
  } catch (error) {
    console.error("Unsubscribe failed", error);
    return page(env, request, "/unsubscribe/", 500, (html) =>
      html.replace('role="alert"></div>', 'role="alert">We couldn’t unsubscribe you right now. Please try again.</div>'));
  }
};

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (/^\/unsubscribe\/?$/.test(url.pathname)) return unsubscribe(request, env);

    if (url.pathname === "/api/subscribe") {
      if (request.method !== "POST") {
        return json({ message: "Method not allowed." }, 405);
      }

      let input;
      try {
        input = await request.json();
      } catch {
        return json({ message: "Invalid request." }, 400);
      }

      // Honeypot. Real users never see or fill this field.
      if (String(input.company ?? "").trim()) {
        return json({ message: "You’re on the list." });
      }

      const email = String(input.email ?? "").trim().toLowerCase();
      const site = String(input.site ?? "").trim().toLowerCase();

      if (!email || email.length > 254 || !emailPattern.test(email)) {
        return json({ message: "Enter a valid email address." }, 400);
      }

      if (site !== "app") {
        return json({ message: "Invalid site." }, 400);
      }

      try {
        await env.DB.prepare(`
          INSERT INTO launch_signups (email, site, unsubscribe_token, created_at, updated_at)
          VALUES (?, ?, lower(hex(randomblob(16))), datetime('now'), datetime('now'))
          ON CONFLICT(email, site) DO UPDATE SET
            updated_at = datetime('now')
        `).bind(email, site).run();

        return json({ message: "You’re on the list. We’ll let you know when we launch." });
      } catch (error) {
        console.error("Signup insert failed", error);
        return json({ message: "Could not save your email right now. Please try again." }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
