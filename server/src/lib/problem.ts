import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An expected failure, sent to the caller as RFC 9457 problem details. */
export class Problem extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly title: string;
  readonly extensions: Record<string, unknown>;

  constructor(status: ContentfulStatusCode, code: string, title: string, extensions: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.title = title;
    this.extensions = extensions;
  }
}

const statusTitles: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  429: "Too Many Requests",
  500: "An error occurred while processing your request.",
};

export const requestFailed = (status: ContentfulStatusCode): Problem =>
  new Problem(status, "request_failed", statusTitles[status] ?? "Request failed");

export const problemResponse = (problem: Problem, correlationId: string): Response =>
  new Response(
    JSON.stringify({
      title: problem.title,
      status: problem.status,
      ...problem.extensions,
      code: problem.code,
      correlationId,
    }),
    { status: problem.status, headers: { "content-type": "application/problem+json" } },
  );
