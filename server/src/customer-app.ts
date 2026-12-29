import { createApp } from "./app.ts";
import { answerWebAppAuth, type Auth, authenticateWebApp } from "./auth.ts";
import type { Services } from "./lib/api.ts";
import { Problem, problemResponse, requestFailed } from "./lib/problem.ts";
import { uuidv7 } from "./lib/ids.ts";

// The way in for the customer web app. Its Worker is the only caller, through a private binding, so the
// public API keeps accepting tokens alone.

export interface CustomerApp {
  services: Omit<Services, "authenticate">;
  auth: Auth;
  /** The app's address, as browsers see it. */
  origin: string;
}

const refuse = (problem: Problem) => problemResponse(problem, uuidv7(new Date()).replaceAll("-", ""));

export const createCustomerApp = ({ services, auth, origin }: CustomerApp) => async (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url);
  const isAuth = pathname.startsWith("/api/auth/");
  if (!isAuth && (!pathname.startsWith("/api/v1/") || pathname.startsWith("/api/v1/webhooks"))) {
    return refuse(new Problem(404, "route_not_found", "Route not found"));
  }
  // Browsers name the site a request comes from, so another website cannot act for someone signed in here.
  if (request.method !== "GET" && request.method !== "HEAD" && request.headers.get("origin") !== origin) return refuse(requestFailed(403));

  let cookies: string[] = [];
  const answer = isAuth
    ? await answerWebAppAuth(auth, request, services.allow)
    : await createApp({
      ...services,
      authenticate: async (headers) => {
        const found = await authenticateWebApp(auth, headers);
        cookies = found.cookies;
        return found.principal;
      },
    }).fetch(request);
  const response = new Response(answer.body, answer);
  for (const cookie of cookies) response.headers.append("set-cookie", cookie);
  response.headers.set("cache-control", "no-store");
  return response;
};
