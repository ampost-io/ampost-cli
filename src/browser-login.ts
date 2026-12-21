import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * `ampost auth login`: the browser login (OAuth-style authorization code with PKCE, RFC 7636, and a
 * loopback redirect, RFC 8252). The CLI listens on 127.0.0.1 on a free port, the browser shows
 * Ampost's consent at `/cli/authorize`, Ampost redirects to `http://127.0.0.1:<port>/callback` with a
 * single-use code, and the CLI trades it with its PKCE verifier for a normal API key at
 * `POST /api/cli-auth/exchange`. Only node built-ins here: Ampost's own tests drive this file
 * against the real endpoints.
 */
export interface BrowserLoginOptions {
  /** Ampost's web app, e.g. `https://ampost.io`. */
  appUrl: string;
  access: "publish" | "read";
  /** Names the key: "Ampost CLI (<hostname>)". */
  hostname: string;
  fetch: typeof fetch;
  /** Opens the URL in a browser; false when it could not (the URL is printed either way). */
  openBrowser(url: string): Promise<boolean>;
  /** Called once with the consent URL, before the browser opens. */
  onUrl(url: string): void;
  /** How long to wait for the browser. Default five minutes, the code's lifetime. */
  timeoutMs?: number;
  userAgent?: string;
}

export interface BrowserLoginResult {
  apiKey: string;
  keyId: string;
  name: string;
  keyPreview: string;
  scopes: string[];
  workspaceId: string;
}

export type BrowserLoginErrorCode = "LOGIN_DENIED" | "LOGIN_TIMEOUT" | "LOGIN_FAILED" | "CONNECTION_ERROR";

export class BrowserLoginError extends Error {
  override name = "BrowserLoginError";
  constructor(
    message: string,
    readonly code: BrowserLoginErrorCode,
    /** The exchange's HTTP status, when it answered. */
    readonly status?: number,
    /** The exchange's OAuth-style error, e.g. `invalid_grant`. */
    readonly reason?: string,
  ) {
    super(message);
  }
}

export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** A hostname the consent screen accepts: letters, digits, `.`, `_`, `-`, at most 63. */
export function cleanHostname(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 63);
}

/** The key goes back over this URL: https only, except a local development server. */
export function checkAppUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BrowserLoginError(`${value} is not a URL`, "LOGIN_FAILED");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new BrowserLoginError(`The Ampost app URL must use https: ${value}`, "LOGIN_FAILED");
  }
  return url;
}

function page(title: string, message: string): string {
  const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>`
    + `<meta name="viewport" content="width=device-width,initial-scale=1"></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5">`
    + `<h1 style="font-size:1.4rem">${escape(title)}</h1><p>${escape(message)}</p></body></html>`;
}

function send(response: ServerResponse, status: number, title: string, message: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  response.end(page(title, message));
}

async function exchange(
  options: BrowserLoginOptions,
  appUrl: URL,
  body: { code: string; code_verifier: string; redirect_uri: string },
): Promise<BrowserLoginResult> {
  let response: Response;
  try {
    response = await options.fetch(new URL("/api/cli-auth/exchange", appUrl).toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(options.userAgent && { "User-Agent": options.userAgent }),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new BrowserLoginError(`Could not reach ${appUrl.origin}: ${(error as Error).message}`, "CONNECTION_ERROR");
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !data || typeof data.api_key !== "string") {
    const description = typeof data?.error_description === "string" ? data.error_description : `HTTP ${response.status}`;
    throw new BrowserLoginError(
      `Ampost refused the login: ${description}`,
      "LOGIN_FAILED",
      response.status,
      typeof data?.error === "string" ? data.error : undefined,
    );
  }
  return {
    apiKey: data.api_key,
    keyId: String(data.key_id ?? ""),
    name: String(data.name ?? ""),
    keyPreview: String(data.key_preview ?? ""),
    scopes: Array.isArray(data.scopes) ? data.scopes.map(String) : [],
    workspaceId: String(data.workspace_id ?? ""),
  };
}

/** Runs the whole login; the callback server is always closed when it settles. */
export async function browserLogin(options: BrowserLoginOptions): Promise<BrowserLoginResult> {
  const appUrl = checkAppUrl(options.appUrl);
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(24).toString("base64url");

  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<BrowserLoginResult>((resolve, reject) => {
      let redirectUri = "";
      let settled = false;
      let exchanging = false;
      const finish = (error: Error | null, result?: BrowserLoginResult) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(result!);
      };

      server = createServer((request: IncomingMessage, response: ServerResponse) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (request.method !== "GET" || url.pathname !== "/callback") {
          send(response, 404, "Not found", "This is the Ampost CLI's login callback.");
          return;
        }
        // Anything without our state is not Ampost's answer to this login: ignore it and keep waiting.
        if (url.searchParams.get("state") !== state) {
          send(response, 400, "Wrong login", "This answer is not for the running `ampost auth login`.");
          return;
        }
        if (settled || exchanging) {
          send(response, 409, "Already done", "This login has finished. Go back to the terminal.");
          return;
        }
        const error = url.searchParams.get("error");
        if (error) {
          const description = url.searchParams.get("error_description");
          send(response, 200, "Login cancelled", description ?? "Nothing was saved. You can close this tab.");
          finish(new BrowserLoginError(
            description ? `The login was not approved: ${description}` : "The login was cancelled in the browser.",
            "LOGIN_DENIED",
          ));
          return;
        }
        const code = url.searchParams.get("code");
        if (!code) {
          send(response, 400, "No code", "The answer has no code. Run `ampost auth login` again.");
          finish(new BrowserLoginError("The browser answered without a code.", "LOGIN_FAILED"));
          return;
        }
        exchanging = true;
        exchange(options, appUrl, { code, code_verifier: verifier, redirect_uri: redirectUri }).then(
          (result) => {
            send(response, 200, "Signed in to the Ampost CLI", "You can close this tab and go back to the terminal.");
            finish(null, result);
          },
          (failure: Error) => {
            send(response, 502, "Login failed", failure.message);
            finish(failure);
          },
        );
      });
      server.on("error", (error) => finish(new BrowserLoginError(`Could not start the login callback: ${error.message}`, "LOGIN_FAILED")));
      server.listen(0, "127.0.0.1", () => {
        const { port } = server!.address() as AddressInfo;
        redirectUri = `http://127.0.0.1:${port}/callback`;
        const authorize = new URL("/cli/authorize", appUrl);
        authorize.search = new URLSearchParams({
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          access: options.access,
          ...(options.hostname && { hostname: options.hostname }),
        }).toString();
        timer = setTimeout(() => finish(new BrowserLoginError(
          "No answer from the browser in time. Run `ampost auth login` again.",
          "LOGIN_TIMEOUT",
        )), options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
        options.onUrl(authorize.toString());
        options.openBrowser(authorize.toString()).catch(() => false);
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (server) {
      const closing = server;
      await new Promise<void>((done) => {
        closing.close(() => done());
        // Node 18.2+: drop idle keep-alive browser connections so close() returns now. Answers in
        // flight finish first (they say `Connection: close`).
        (closing as Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
      });
    }
  }
}
