import type { Hono } from "hono";
import { html, raw } from "hono/html";
import { renderSVG } from "uqr";
import { minimumPassword } from "../auth.ts";
import { type AppEnv, clientAddress, type Ctx } from "../lib/api.ts";
import { type Html, page } from "./layout.ts";

// Signing in to the staff site: password, then a code from an authenticator app.

export interface StaffSignIn {
  /** Returns null when the email or password is wrong. */
  signIn: (email: string, password: string, headers: Headers) => Promise<{ needsCode: boolean; cookies: string[] } | null>;
  /** Checks the second step, with an app's code or a backup code. */
  checkCode: (code: string, headers: Headers) => Promise<{ cookies: string[] } | "wrong" | "locked" | "expired">;
  /** Returns what an authenticator app needs, or null when the password is wrong. */
  startTwoStep: (password: string, headers: Headers) => Promise<{ address: string; backupCodes: string[] } | null>;
  /** Turns two-step sign-in on once the app's first code is right, and signs out everywhere else. */
  finishTwoStep: (code: string, headers: Headers) => Promise<string[] | null>;
  sendPasswordCode: (email: string, headers: Headers) => Promise<void>;
  resetPassword: (email: string, code: string, password: string, headers: Headers) => Promise<boolean>;
  /** Returns the cookies that sign the person out. */
  signOut: (headers: Headers) => Promise<string[]>;
}

export const field = async (c: Ctx, name: string): Promise<string> => (await exactField(c, name)).trim();
/** A password may begin or end with a space. */
const exactField = async (c: Ctx, name: string): Promise<string> => {
  const value = (await c.req.parseBody())[name];
  return typeof value === "string" ? value : "";
};
const codeField = async (c: Ctx): Promise<string> => (await field(c, "code")).replace(/\s/g, "");
/** Only ever a page of this site. */
const localPath = (path: string): string => (/^\/staff\/[\w/?=%.-]*$/.test(path) ? path : "/");

type Status = 200 | 400 | 401 | 429;
const problem = (text: string) => (text ? html`<p class="notice error" role="alert">${text}</p>` : "");
const tooMany = "Too many attempts. Try again in a minute.";
const withPicture = (c: Ctx, title: string, form: Html, status: Status) => page(c, title, html`<div class="welcome">
${form}
<img src="/admin/assets/support.svg" alt="" width="640" height="480">
</div>`, status);

export const signInPage = (c: Ctx, next: string, error = "", email = "", status: Status = 200, done = "") => withPicture(c, "Sign in", html`<form class="panel" method="post" action="/sign-in">
<h1>Staff sign in</h1>
${done ? html`<p class="notice success" role="status">${done}</p>` : problem(error)}
<input type="hidden" name="next" value="${next}">
<div><label for="email">Email</label><input id="email" name="email" type="email" value="${email}" autocomplete="username" required></div>
<div><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
<button class="primary" type="submit">Sign in</button>
<p><a href="/forgot-password">Forgot your password?</a></p>
</form>`, status);

const codePage = (c: Ctx, next: string, error = "", status: Status = 200) => withPicture(c, "Enter your code", html`<form class="panel" method="post" action="/two-step">
<h1>Enter your code</h1>
${problem(error)}
<input type="hidden" name="next" value="${next}">
<div><label for="code">Code from your authenticator app, or a backup code</label><input id="code" name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="20" required autofocus></div>
<button class="primary" type="submit">Sign in</button>
</form>`, status);

const setUpPage = (c: Ctx, error = "", status: Status = 200) => withPicture(c, "Set up two-step sign-in", html`<form class="panel" method="post" action="/set-up-two-step">
<h1>Set up two-step sign-in</h1>
<p>You need an authenticator app on your phone.</p>
${problem(error)}
<div><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
<button class="primary" type="submit">Continue</button>
</form>`, status);

const confirmForm = html`<form class="panel" method="post" action="/set-up-two-step/confirm">
<div><label for="code">Six-digit code from the app</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" required></div>
<button class="primary" type="submit">Turn on two-step sign-in</button>
</form>`;
const secretPage = (c: Ctx, address: string, backupCodes: string[]) => page(c, "Set up two-step sign-in", html`<h1>Set up two-step sign-in</h1>
<section class="panel"><h2>Scan this with your authenticator app</h2>
<div class="qr" role="img" aria-label="Setup code for your authenticator app">${raw(renderSVG(address))}</div>
<p>Or enter this key: <code>${new URL(address).searchParams.get("secret")}</code></p></section>
<section class="panel"><h2>Save your backup codes</h2>
<p>Each one signs you in once if you lose your phone. They are not shown again.</p>
<ul class="codes">${backupCodes.map((value) => html`<li><code>${value}</code></li>`)}</ul></section>
${confirmForm}`);

const forgotPage = (c: Ctx, error = "", email = "", status: Status = 200) => withPicture(c, "Reset your password", html`<form class="panel" method="post" action="/forgot-password">
<h1>Reset your password</h1>
${problem(error)}
<div><label for="email">Email</label><input id="email" name="email" type="email" value="${email}" autocomplete="username" required></div>
<button class="primary" type="submit">Email me a code</button>
<p><a href="/">Back to sign in</a></p>
</form>`, status);

const newPasswordPage = (c: Ctx, email: string, error = "", status: Status = 200) => withPicture(c, "Choose a new password", html`<form class="panel" method="post" action="/reset-password">
<h1>Choose a new password</h1>
${error ? problem(error) : html`<p>If ${email} has an account, we have emailed it a code.</p>`}
<input type="hidden" name="email" value="${email}">
<div><label for="code">Code from the email</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required></div>
<div><label for="password">New password, at least ${minimumPassword} characters</label><input id="password" name="password" type="password" minlength="${minimumPassword}" maxlength="128" autocomplete="new-password" required></div>
<button class="primary" type="submit">Change password</button>
<p><a href="/forgot-password">Send another code</a></p>
</form>`, status);

export const showSignIn = (c: Ctx) => signInPage(c, localPath(c.req.query("next") ?? ""), "", "", 200,
  c.req.query("done") === "password" ? "Your password is changed. Sign in with the new one." : "");

export function addAccountPages(app: Hono<AppEnv>, staff: StaffSignIn): void {
  const isAllowed = (c: Ctx) => c.get("services").allow("SIGN_IN", clientAddress(c));
  const goTo = (c: Ctx, path: string, cookies: string[] = []) => {
    for (const cookie of cookies) c.header("set-cookie", cookie, { append: true });
    return c.redirect(path, 303);
  };
  const needsSetUp = (c: Ctx) => c.get("principal")?.needsTwoStep === true;

  app.post("/sign-in", async (c) => {
    const email = await field(c, "email");
    const next = localPath(await field(c, "next"));
    if (!(await isAllowed(c))) return signInPage(c, next, tooMany, email, 429);
    const result = await staff.signIn(email, await exactField(c, "password"), c.req.raw.headers);
    if (!result) return signInPage(c, next, "The email or password is wrong.", email, 401);
    return goTo(c, result.needsCode ? `/two-step?next=${encodeURIComponent(next)}` : next, result.cookies);
  });
  app.post("/sign-out", async (c) => goTo(c, "/", await staff.signOut(c.req.raw.headers)));

  app.get("/two-step", (c) => codePage(c, localPath(c.req.query("next") ?? "")));
  app.post("/two-step", async (c) => {
    const next = localPath(await field(c, "next"));
    if (!(await isAllowed(c))) return codePage(c, next, tooMany, 429);
    const result = await staff.checkCode(await codeField(c), c.req.raw.headers);
    if (result === "wrong") return codePage(c, next, "That code is wrong or has already changed.", 401);
    if (result === "locked") return codePage(c, next, "Too many wrong codes. Try again in 15 minutes.", 429);
    if (result === "expired") return signInPage(c, next, "Sign in again to get a new try.", "", 401);
    return goTo(c, next, result.cookies);
  });

  app.get("/set-up-two-step", (c) => (needsSetUp(c) ? setUpPage(c) : goTo(c, "/")));
  app.post("/set-up-two-step", async (c) => {
    if (!needsSetUp(c)) return goTo(c, "/");
    if (!(await isAllowed(c))) return setUpPage(c, tooMany, 429);
    const secret = await staff.startTwoStep(await exactField(c, "password"), c.req.raw.headers);
    return secret ? secretPage(c, secret.address, secret.backupCodes) : setUpPage(c, "The password is wrong.", 401);
  });
  app.post("/set-up-two-step/confirm", async (c) => {
    if (!needsSetUp(c)) return goTo(c, "/");
    const again = (text: string, status: Status) => page(c, "Set up two-step sign-in", html`<h1>Set up two-step sign-in</h1>
${problem(text)}
${confirmForm}
<p><a href="/set-up-two-step">Start again</a></p>`, status);
    if (!(await isAllowed(c))) return again(tooMany, 429);
    const cookies = await staff.finishTwoStep(await codeField(c), c.req.raw.headers);
    if (!cookies) return again("That code is wrong or has already changed. Enter the one the app shows now.", 401);
    console.info(JSON.stringify({ message: "two-step sign-in turned on", subject: c.get("principal")!.subject }));
    return goTo(c, "/", cookies);
  });

  app.get("/forgot-password", (c) => forgotPage(c));
  app.post("/forgot-password", async (c) => {
    const email = await field(c, "email");
    if (!email.includes("@")) return forgotPage(c, "Enter your email address.", email, 400);
    if (!(await isAllowed(c)) || !(await c.get("services").allow("EMAIL_CODE", email.toLowerCase()))) return forgotPage(c, tooMany, email, 429);
    await staff.sendPasswordCode(email, c.req.raw.headers);
    return newPasswordPage(c, email);
  });
  app.post("/reset-password", async (c) => {
    const email = await field(c, "email");
    const password = await exactField(c, "password");
    if (!(await isAllowed(c))) return newPasswordPage(c, email, tooMany, 429);
    if (password.length < minimumPassword) return newPasswordPage(c, email, `Use at least ${minimumPassword} characters.`, 400);
    const isChanged = await staff.resetPassword(email, await codeField(c), password, c.req.raw.headers);
    return isChanged ? goTo(c, "/?done=password") : newPasswordPage(c, email, "That code is wrong or too old. Send another one.", 400);
  });
}
