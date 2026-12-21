import { hostname as osHostname } from "node:os";
import { Ampost, AuthenticationError, PermissionDeniedError, VERSION as SDK_VERSION } from "ampost";
import { BrowserLoginError, browserLogin, cleanHostname } from "../browser-login.js";
import type { Command, Context } from "../cli.js";
import { configPath, deleteConfig, maskKey, readConfig, resolveCredentials, writeConfig, type Env } from "../config.js";
import { CliError, EXIT, UsageError, type ExitCode } from "../errors.js";
import { fields } from "../format.js";
import { VERSION } from "../version.js";
import { flag } from "./shared.js";

const API_KEYS_PAGE = "https://ampost.io/app/settings/api-keys?ref=cli";

export const login: Command = {
  name: "login",
  summary: "Save an API key in your config directory",
  options: {
    "no-verify": { type: "boolean", help: "Save the key without checking it against the API" },
  },
  help: `Reads the key from a hidden prompt, or from stdin when stdin is not a terminal:

  ampost login
  printf '%s' "$AMPOST_API_KEY" | ampost login

Create a key at https://ampost.io/app/settings/api-keys?ref=cli. The key is stored, readable by
you only, in config.json in the ampost config directory (~/.config/ampost on Linux, ~/Library/Application
Support/ampost on macOS, %APPDATA%\\ampost on Windows; AMPOST_CONFIG_DIR overrides it).
AMPOST_API_KEY, when set, is used instead of the stored key.`,
  async run(ctx, input) {
    const { io, env } = ctx.deps;
    const raw = io.stdinIsTTY ? await io.promptSecret("Ampost API key: ") : await io.readStdin();
    const apiKey = raw.trim();
    if (!apiKey) throw new UsageError("No API key given");
    if (/\s/.test(apiKey)) throw new UsageError("The API key contains spaces: paste only the key");

    const baseUrl = env.AMPOST_BASE_URL || undefined;
    let verified = false;
    let warning: string | undefined;
    if (!flag(input, "no-verify")) {
      const client = new Ampost({
        apiKey,
        ...(baseUrl && { baseUrl }),
        ...(ctx.deps.fetch && { fetch: ctx.deps.fetch }),
      });
      try {
        // Any key may call it unless its scopes leave out posts:read; a 403 still proves the key is real.
        await client.platforms.list({ limit: 1 });
        verified = true;
      } catch (error) {
        if (error instanceof AuthenticationError) {
          throw new CliError("The API refused this key: it is wrong or revoked. Nothing was saved.", EXIT.AUTH, error.code);
        }
        if (!(error instanceof PermissionDeniedError)) throw error;
        verified = true;
        warning = "The key is valid but lacks the posts:read scope; some commands will fail with exit code 4.";
      }
    }

    const path = await writeConfig(env, { apiKey, ...(baseUrl && { baseUrl }) });
    const lines = [`Saved ${maskKey(apiKey)} to ${path}`];
    if (warning) lines.push(warning);
    if (env.AMPOST_API_KEY && env.AMPOST_API_KEY !== apiKey) {
      lines.push("Note: AMPOST_API_KEY is set in this shell and is used instead of the saved key.");
    }
    return { data: { saved: true, verified, path, key: maskKey(apiKey), ...(baseUrl && { baseUrl }) }, text: lines.join("\n") };
  },
};

export const logout: Command = {
  name: "logout",
  summary: "Delete the saved API key",
  async run(ctx) {
    const { env } = ctx.deps;
    const removed = await deleteConfig(env);
    const lines = [removed ? `Deleted the key saved in ${configPath(env)}` : "No key was saved."];
    if (removed) lines.push(`The key itself stays valid until you revoke it: ${API_KEYS_PAGE}`);
    if (env.AMPOST_API_KEY) lines.push("AMPOST_API_KEY is still set in this shell.");
    return { data: { removed, path: configPath(env) }, text: lines.join("\n") };
  },
};

export const status: Command = {
  name: "status",
  summary: "Show which API key is used, without calling the API",
  async run(ctx) {
    const { env } = ctx.deps;
    const credentials = await resolveCredentials(env);
    const saved = await readConfig(env);
    const data = {
      authenticated: Boolean(credentials),
      source: credentials?.source ?? null,
      key: credentials ? maskKey(credentials.apiKey) : null,
      baseUrl: credentials?.baseUrl ?? "https://api.ampost.io",
      configPath: configPath(env),
      savedKey: saved.apiKey ? maskKey(saved.apiKey) : null,
    };
    if (!credentials) {
      return {
        data,
        text: "Not logged in. Run `ampost auth login`, or set AMPOST_API_KEY.",
        exitCode: EXIT.AUTH,
      };
    }
    return {
      data,
      text: fields([
        ["Key", data.key],
        ["From", credentials.source === "env" ? "AMPOST_API_KEY" : data.configPath],
        ["API", data.baseUrl],
      ]),
    };
  },
};

/**
 * Where the browser login goes: AMPOST_APP_URL, else AMPOST_BASE_URL when it points at another
 * server (a local one), else https://ampost.io.
 */
export function appUrl(env: Env): string {
  if (env.AMPOST_APP_URL) return env.AMPOST_APP_URL;
  if (env.AMPOST_BASE_URL) {
    try {
      const base = new URL(env.AMPOST_BASE_URL);
      if (base.hostname !== "api.ampost.io") return base.origin;
    } catch {
      // The SDK reports a bad AMPOST_BASE_URL on the first call.
    }
  }
  return "https://ampost.io";
}

function loginExitCode(error: BrowserLoginError): ExitCode {
  if (error.code === "LOGIN_DENIED") return EXIT.AUTH;
  if (error.code === "CONNECTION_ERROR") return EXIT.UNAVAILABLE;
  if (error.code === "LOGIN_TIMEOUT" || error.status === undefined) return EXIT.ERROR;
  if (error.status === 429) return EXIT.RATE_LIMITED;
  if (error.status >= 500) return EXIT.UNAVAILABLE;
  if (error.status === 403) return EXIT.FORBIDDEN;
  return EXIT.AUTH;
}

export const authLogin: Command = {
  name: "auth login",
  summary: "Sign in through the browser and save a new API key",
  options: {
    "no-browser": { type: "boolean", help: "Print the sign-in URL instead of opening a browser" },
    "read-only": { type: "boolean", help: "Ask for read-only access (posts, accounts, analytics)" },
  },
  help: `Opens ampost.io in your browser. After you allow it there (signed in to your Ampost account), Ampost
creates an API key named "Ampost CLI (<this computer>)" and hands it to this command on 127.0.0.1, protected
with PKCE. The key is saved like \`ampost login\` saves one (config.json in the ampost config directory,
readable by you only) and is never printed. See or revoke it at ${API_KEYS_PAGE}.

  ampost auth login
  ampost auth login --no-browser    # on a server: open the printed URL on any device signed in to Ampost
                                    # whose browser can reach this machine's 127.0.0.1 (e.g. an SSH tunnel)

The consent screen lets you choose Publish and read or Read only, the workspace, and webhooks. The URL is
printed on stderr, also with --json. AMPOST_API_KEY, when set, is used instead of the saved key.`,
  async run(ctx, input) {
    const { env, io } = ctx.deps;
    const noBrowser = flag(input, "no-browser");
    const app = appUrl(env);
    let result;
    try {
      result = await browserLogin({
        appUrl: app,
        access: flag(input, "read-only") ? "read" : "publish",
        hostname: cleanHostname(ctx.deps.hostname ?? osHostname()),
        fetch: ctx.deps.fetch ?? fetch,
        userAgent: `ampost-cli/${VERSION} ampost-node/${SDK_VERSION}`,
        openBrowser: async (url) => (!noBrowser && ctx.deps.openUrl ? ctx.deps.openUrl(url) : false),
        // On stderr even with --json: stdout stays one JSON document, and an agent can show the URL.
        onUrl: (url) => io.stderr(noBrowser || !ctx.deps.openUrl
          ? `Open this URL in a browser signed in to Ampost:\n\n  ${url}\n\nWaiting for the answer…\n`
          : `Opening the browser to sign in. If it does not open, visit:\n\n  ${url}\n\nWaiting for the answer…\n`),
      });
    } catch (error) {
      if (error instanceof BrowserLoginError) {
        throw new CliError(`${error.message}${error.code === "LOGIN_DENIED" ? " Nothing was saved." : ""}`, loginExitCode(error), error.code, {
          ...(error.status !== undefined && { status: error.status }),
          ...(error.reason && { reason: error.reason }),
        });
      }
      throw error;
    }

    const baseUrl = env.AMPOST_BASE_URL || undefined;
    const path = await writeConfig(env, { apiKey: result.apiKey, ...(baseUrl && { baseUrl }) });
    const key = maskKey(result.apiKey);
    const lines = [`Signed in. Saved the new key "${result.name}" (${key}) to ${path}`, `Scopes: ${result.scopes.join(", ")}`];
    if (env.AMPOST_API_KEY && env.AMPOST_API_KEY !== result.apiKey) {
      lines.push("Note: AMPOST_API_KEY is set in this shell and is used instead of the saved key.");
    }
    return {
      data: {
        saved: true,
        path,
        key,
        keyId: result.keyId,
        name: result.name,
        scopes: result.scopes,
        workspaceId: result.workspaceId,
        ...(baseUrl && { baseUrl }),
      },
      text: lines.join("\n"),
    };
  },
};

interface WorkspaceInfo {
  id?: string;
  name?: string;
  personal?: boolean;
  role?: string;
  access?: { scopes?: string[]; platformSetIds?: string[] | null };
}

/** `GET /api/workspaces/current` (workspace_get): any valid key may call it. */
async function currentWorkspace(ctx: Context, apiKey: string, baseUrl: string): Promise<WorkspaceInfo> {
  let response: Response;
  try {
    response = await (ctx.deps.fetch ?? fetch)(`${baseUrl.replace(/\/+$/, "")}/api/workspaces/current`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "User-Agent": `ampost-cli/${VERSION} ampost-node/${SDK_VERSION}`,
      },
    });
  } catch (error) {
    throw new CliError(`Could not reach ${baseUrl}: ${(error as Error).message}`, EXIT.UNAVAILABLE, "CONNECTION_ERROR");
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok && body) return body as WorkspaceInfo;
  const apiError = (body?.error ?? {}) as { code?: string; message?: string };
  const code = apiError.code ?? `HTTP_${response.status}`;
  if (response.status === 401) {
    throw new CliError("The API refused the key: it is wrong or revoked. Run `ampost auth login` again.", EXIT.AUTH, code);
  }
  if (response.status === 403) throw new CliError(apiError.message ?? "Forbidden", EXIT.FORBIDDEN, code);
  if (response.status === 429) throw new CliError(apiError.message ?? "Rate limited", EXIT.RATE_LIMITED, code);
  throw new CliError(apiError.message ?? `HTTP ${response.status}`, response.status >= 500 ? EXIT.UNAVAILABLE : EXIT.ERROR, code);
}

export const authStatus: Command = {
  name: "auth status",
  summary: "Check the API key in use against the API: source, workspace, role and scopes",
  help: "Exit code 3 when there is no key or the API refuses it. `ampost status` shows the same without calling the API.",
  async run(ctx) {
    const { env } = ctx.deps;
    const credentials = await resolveCredentials(env);
    const baseUrl = credentials?.baseUrl ?? "https://api.ampost.io";
    if (!credentials) {
      return {
        data: { authenticated: false, source: null, key: null, baseUrl, configPath: configPath(env), workspace: null },
        text: "Not logged in. Run `ampost auth login`, or set AMPOST_API_KEY.",
        exitCode: EXIT.AUTH,
      };
    }
    const workspace = await currentWorkspace(ctx, credentials.apiKey, baseUrl);
    const data = {
      authenticated: true,
      source: credentials.source,
      key: maskKey(credentials.apiKey),
      baseUrl,
      configPath: configPath(env),
      workspace,
    };
    return {
      data,
      text: fields([
        ["Key", data.key],
        ["From", credentials.source === "env" ? "AMPOST_API_KEY" : data.configPath],
        ["API", baseUrl],
        ["Workspace", workspace.name ? `${workspace.name}${workspace.personal ? " (personal)" : ""}` : null],
        ["Role", workspace.role ?? null],
        ["Scopes", workspace.access?.scopes?.join(", ") ?? null],
      ]),
    };
  },
};

export const authLogout: Command = {
  ...logout,
  name: "auth logout",
  summary: "Delete the saved API key (AMPOST_API_KEY is not touched)",
};
