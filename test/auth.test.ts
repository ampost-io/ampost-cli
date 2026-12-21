import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BrowserLoginError, browserLogin, checkAppUrl, cleanHostname } from "../src/browser-login.js";
import { appUrl } from "../src/commands/auth.js";
import { maskKey } from "../src/config.js";
import { EXIT } from "../src/errors.js";
import { apiError, cli, fakeApi, json, KEY, tempDir, type Call } from "./helpers.js";

const NO_ENV_KEY = { AMPOST_API_KEY: undefined };
const EXCHANGE = "POST https://ampost.io/api/cli-auth/exchange";
const NEW_KEY = "amp_live_from_browser_login_0123456789abcdef";

const minted = () => json(200, {
  api_key: NEW_KEY,
  key_id: "66666666-6666-4666-8666-666666666666",
  name: "Ampost CLI (test-host)",
  key_preview: "amp_live_...cdef",
  scopes: ["posts:read", "posts:write"],
  workspace_id: "77777777-7777-4777-8777-777777777777",
});

/** A browser that approves (or answers `error`) by calling the CLI's callback, as Ampost's redirect would. */
function browser(answer: { error?: string; description?: string; state?: string } = {}) {
  const opened: URL[] = [];
  const pages: string[] = [];
  const openUrl = async (url: string) => {
    const authorize = new URL(url);
    opened.push(authorize);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    if (answer.error) callback.searchParams.set("error", answer.error);
    else callback.searchParams.set("code", "amp_cac_test_code");
    if (answer.description) callback.searchParams.set("error_description", answer.description);
    callback.searchParams.set("state", answer.state ?? authorize.searchParams.get("state")!);
    // Not awaited: the CLI answers the page after its exchange.
    void fetch(callback).then(async (response) => void pages.push(await response.text()));
    return true;
  };
  return { openUrl, opened, pages };
}

describe("auth login", () => {
  it("opens the consent page, takes the callback, exchanges the code with the PKCE verifier and saves the key", async () => {
    const dir = tempDir();
    const api = fakeApi({ [EXCHANGE]: minted });
    const b = browser();
    const r = await cli(["auth", "login"], { env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir }, fetch: api.fetch, openUrl: b.openUrl });
    assert.equal(r.code, EXIT.OK, r.stderr);

    const authorize = b.opened[0]!;
    assert.equal(authorize.origin + authorize.pathname, "https://ampost.io/cli/authorize");
    assert.match(authorize.searchParams.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("access"), "publish");
    assert.equal(authorize.searchParams.get("hostname"), "test-host");
    assert.ok(authorize.searchParams.get("state")!.length >= 32);

    const exchange = api.calls[0]! as Call & { body: Record<string, string> };
    assert.equal(exchange.body.code, "amp_cac_test_code");
    assert.equal(exchange.body.redirect_uri, authorize.searchParams.get("redirect_uri"));
    assert.equal(
      createHash("sha256").update(exchange.body.code_verifier!).digest("base64url"),
      authorize.searchParams.get("code_challenge"),
    );

    const path = join(dir, "config.json");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { apiKey: NEW_KEY });
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(!r.stdout.includes(NEW_KEY) && !r.stderr.includes(NEW_KEY), "never prints the key");
    assert.match(r.stdout, /Signed in\. Saved the new key "Ampost CLI \(test-host\)"/);
    assert.match(r.stderr, /Opening the browser/);
    await waitFor(() => b.pages.length === 1);
    assert.match(b.pages[0]!, /Signed in to the Ampost CLI/);

    // The saved key is used without AMPOST_API_KEY, and AMPOST_API_KEY wins over it.
    const status = await cli(["status", "--json"], { env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir } });
    assert.equal(status.json.source, "config");
    assert.equal(status.json.key, maskKey(NEW_KEY));
    const env = await cli(["status", "--json"], { env: { AMPOST_API_KEY: KEY, AMPOST_CONFIG_DIR: dir } });
    assert.equal(env.json.source, "env");
    assert.equal(env.json.key, maskKey(KEY));
  });

  it("prints JSON without the key, and asks for read-only access", async () => {
    const api = fakeApi({ [EXCHANGE]: minted });
    const b = browser();
    const r = await cli(["auth", "login", "--read-only", "--json"], { fetch: api.fetch, openUrl: b.openUrl });
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.equal(b.opened[0]!.searchParams.get("access"), "read");
    assert.equal(r.json.saved, true);
    assert.equal(r.json.key, maskKey(NEW_KEY));
    assert.equal(r.json.name, "Ampost CLI (test-host)");
    assert.ok(!r.stdout.includes(NEW_KEY));
    // The URL still goes to stderr, for an agent to show.
    assert.match(r.stderr, /https:\/\/ampost\.io\/cli\/authorize\?/);
  });

  it("--no-browser prints the URL and does not open a browser", async () => {
    const dir = tempDir();
    const api = fakeApi({ [EXCHANGE]: minted });
    const b = browser();
    let opened = false;
    const r = await cli(["auth", "login", "--no-browser"], {
      env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir },
      fetch: api.fetch,
      openUrl: async () => (opened = true),
      // The user copies the printed URL into a browser.
      onStderr: (text) => {
        const url = text.match(/https:\/\/ampost\.io\/cli\/authorize\?\S+/)?.[0];
        if (url) void b.openUrl(url);
      },
    });
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.equal(opened, false);
    assert.match(r.stderr, /Open this URL in a browser signed in to Ampost/);
    assert.ok(existsSync(join(dir, "config.json")));
  });

  it("saves nothing when the user cancels in the browser", async () => {
    const dir = tempDir();
    const api = fakeApi({});
    const b = browser({ error: "access_denied" });
    const r = await cli(["auth", "login", "--json"], { env: { AMPOST_CONFIG_DIR: dir }, fetch: api.fetch, openUrl: b.openUrl });
    assert.equal(r.code, EXIT.AUTH);
    assert.equal(r.json.error.code, "LOGIN_DENIED");
    assert.match(r.json.error.message, /Nothing was saved/);
    assert.equal(api.calls.length, 0);
    assert.ok(!existsSync(join(dir, "config.json")));
  });

  it("shows Ampost's reason when the plan has no API access", async () => {
    const b = browser({ error: "access_denied", description: "Your Ampost plan does not include API access." });
    const r = await cli(["auth", "login"], { openUrl: b.openUrl });
    assert.equal(r.code, EXIT.AUTH);
    assert.match(r.stderr, /plan does not include API access/);
  });

  it("maps a refused exchange to exit codes and saves nothing", async () => {
    for (const [status, error, exit] of [
      [400, "invalid_grant", EXIT.AUTH],
      [403, "access_denied", EXIT.FORBIDDEN],
      [429, "slow_down", EXIT.RATE_LIMITED],
      [503, "server_error", EXIT.UNAVAILABLE],
    ] as const) {
      const dir = tempDir();
      const api = fakeApi({ [EXCHANGE]: () => json(status, { error, error_description: `nope ${status}` }) });
      const r = await cli(["auth", "login", "--json"], { env: { AMPOST_CONFIG_DIR: dir }, fetch: api.fetch, openUrl: browser().openUrl });
      assert.equal(r.code, exit, `HTTP ${status}`);
      assert.equal(r.json.error.code, "LOGIN_FAILED");
      assert.equal(r.json.error.details.reason, error);
      assert.match(r.json.error.message, new RegExp(`nope ${status}`));
      assert.ok(!existsSync(join(dir, "config.json")));
    }
  });

  it("ignores a callback with another state and keeps waiting for the real one", async () => {
    const api = fakeApi({ [EXCHANGE]: minted });
    const real = browser();
    const stray = browser({ state: "not-the-state" });
    const r = await cli(["auth", "login"], {
      fetch: api.fetch,
      openUrl: async (url) => {
        await stray.openUrl(url);
        await waitFor(() => stray.pages.length === 1);
        return real.openUrl(url);
      },
    });
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.match(stray.pages[0]!, /not for the running/);
    assert.equal(api.calls.length, 1);
  });

  it("gives up after the timeout and closes the callback server", async () => {
    let redirect = "";
    await assert.rejects(
      browserLogin({
        appUrl: "https://ampost.io",
        access: "publish",
        hostname: "h",
        fetch: (() => assert.fail("no exchange")) as typeof fetch,
        openBrowser: async (url) => {
          redirect = new URL(url).searchParams.get("redirect_uri")!;
          return true;
        },
        onUrl: () => {},
        timeoutMs: 20,
      }),
      (error: unknown) => error instanceof BrowserLoginError && error.code === "LOGIN_TIMEOUT",
    );
    await assert.rejects(fetch(redirect), "the port is closed");
  });

  it("refuses a non-https app URL, except a local server", () => {
    assert.throws(() => checkAppUrl("http://ampost.io"), /must use https/);
    assert.equal(checkAppUrl("http://localhost:3000").host, "localhost:3000");
    assert.equal(appUrl({}), "https://ampost.io");
    assert.equal(appUrl({ AMPOST_BASE_URL: "https://api.ampost.io" }), "https://ampost.io");
    assert.equal(appUrl({ AMPOST_BASE_URL: "http://localhost:3000/" }), "http://localhost:3000");
    assert.equal(appUrl({ AMPOST_APP_URL: "https://staging.example", AMPOST_BASE_URL: "http://localhost:3000" }), "https://staging.example");
    assert.equal(cleanHostname("Jan's MacBook Pro.local"), "Jan-s-MacBook-Pro.local");
  });
});

describe("auth status and auth logout", () => {
  const workspace = {
    id: "77777777-7777-4777-8777-777777777777",
    name: "Acme",
    personal: false,
    role: "editor",
    access: { scopes: ["posts:read", "posts:write"], platformSetIds: null },
  };

  it("checks the key with workspace_get and shows where it comes from", async () => {
    const api = fakeApi({ "GET /api/workspaces/current": () => json(200, workspace) });
    const r = await cli(["auth", "status"], { fetch: api.fetch });
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.equal(api.calls[0]!.headers.get("authorization"), `Bearer ${KEY}`);
    assert.match(api.calls[0]!.headers.get("user-agent")!, /^ampost-cli\//);
    assert.match(r.stdout, /From: +AMPOST_API_KEY/);
    assert.match(r.stdout, /Workspace: +Acme\n/);
    assert.match(r.stdout, /Role: +editor/);

    const j = await cli(["auth", "status", "--json"], { fetch: api.fetch });
    assert.equal(j.json.authenticated, true);
    assert.equal(j.json.source, "env");
    assert.deepEqual(j.json.workspace, workspace);
  });

  it("exits 3 without a key, or when the API refuses it", async () => {
    const none = await cli(["auth", "status", "--json"], { env: NO_ENV_KEY });
    assert.equal(none.code, EXIT.AUTH);
    assert.equal(none.json.authenticated, false);

    const api = fakeApi({ "GET /api/workspaces/current": apiError(401, "UNAUTHORIZED", "Invalid API key") });
    const refused = await cli(["auth", "status", "--json"], { fetch: api.fetch });
    assert.equal(refused.code, EXIT.AUTH);
    assert.equal(refused.json.error.code, "UNAUTHORIZED");
  });

  it("auth logout deletes the saved key and leaves AMPOST_API_KEY alone", async () => {
    const dir = tempDir();
    const login = await cli(["auth", "login"], {
      env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir },
      fetch: fakeApi({ [EXCHANGE]: minted }).fetch,
      openUrl: browser().openUrl,
    });
    assert.equal(login.code, EXIT.OK, login.stderr);

    const out = await cli(["auth", "logout", "--json"], { env: { AMPOST_API_KEY: KEY, AMPOST_CONFIG_DIR: dir } });
    assert.equal(out.code, EXIT.OK);
    assert.deepEqual(out.json, { removed: true, path: join(dir, "config.json") });
    assert.ok(!existsSync(join(dir, "config.json")));
    const after = await cli(["status", "--json"], { env: { AMPOST_API_KEY: KEY, AMPOST_CONFIG_DIR: dir } });
    assert.equal(after.json.source, "env");
    const gone = await cli(["auth", "status"], { env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir } });
    assert.equal(gone.code, EXIT.AUTH);

    const again = await cli(["auth", "logout"], { env: { ...NO_ENV_KEY, AMPOST_CONFIG_DIR: dir } });
    assert.match(again.stdout, /No key was saved/);
  });

  it("lists the auth group", async () => {
    const r = await cli(["auth"]);
    assert.equal(r.code, EXIT.OK);
    assert.match(r.stdout, /ampost auth login +Sign in through the browser/);
    assert.match(r.stdout, /ampost auth status/);
    assert.match(r.stdout, /ampost auth logout/);
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), "timed out waiting");
}
