import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import test, { after, before } from "node:test";
import { WebSocket } from "ws";

import type { TerminalServerMessage } from "../shared/schemas/terminal.schema.js";
import { DeployServerStore, keyLine } from "../src/core/deploy-servers.js";
import type { Store } from "../src/core/store.js";
import { IDLE_MINUTES, TerminalManager } from "../src/core/terminals.js";
import { FakeSshServer } from "./fake-ssh.js";
import { FakeGitHub, TEST_AUTH_SECRET, TEST_USER, TEST_VAULT_KEY, TrackerServer, baseEnv, cookiesOf, freePort, makeTempDir, runUserCommand, signIn, totpCode, waitFor } from "./helpers.js";

/**
 * Terminal d'un dépôt de bout en bout : serveur réel lancé par `serve`, faux
 * serveur SSH et WebSocket réelle, avec un compte à double authentification et
 * un autre sans.
 */

const SECOND = { email: "second@example.com", password: "second long password" };
const SIZE = { cols: 80, rows: 24 };

let server: TrackerServer;
let github: FakeGitHub;
let ssh: FakeSshServer;
let temp: { dir: string; cleanup: () => void };
let baseUrl = "";
let cookie = "";
let secondCookie = "";
let serverId = "";
let publicKey = "";

async function call(method: string, route: string, body?: unknown, as = cookie): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}/api/${route}`, {
    method,
    headers: { Cookie: as, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

const TERMINAL = "repos/octo/app/terminal";

/** Page reliée à un terminal : sa sortie cumulée et la raison de sa fermeture. */
class Page {
  output = "";
  closed: string | null = null;
  readonly socket: WebSocket;

  constructor(id: string, ticket: string, headers: Record<string, string> = { Cookie: cookie, Origin: baseUrl }) {
    this.socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/terminals/${id}/stream?ticket=${ticket}`, { headers });
    this.socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as TerminalServerMessage;
      if (message.type === "closed") this.closed = message.reason;
      else this.output += message.data;
    });
  }

  /** 101 quand la liaison s'ouvre, sinon le code HTTP du refus. */
  handshake(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.socket.once("open", () => resolve(101));
      this.socket.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode!);
        this.socket.terminate();
      });
      this.socket.on("error", (err) => reject(err));
    });
  }

  type(data: string): void {
    this.socket.send(JSON.stringify({ type: "input", data }));
  }

  async sees(text: string): Promise<void> {
    await waitFor(`« ${text} »`, () => this.output, (output) => output.includes(text), 20_000);
  }
}

async function openPage(): Promise<Page> {
  const ticket = await call("POST", `${TERMINAL}/ticket`);
  assert.equal(ticket.status, 200, ticket.json.error);
  const page = new Page(ticket.json.terminalId, ticket.json.ticket);
  assert.equal(await page.handshake(), 101);
  return page;
}

async function open(): Promise<any> {
  const opened = await call("POST", TERMINAL, SIZE);
  assert.equal(opened.status, 200, opened.json.error);
  return opened.json.terminal;
}

before(async () => {
  temp = makeTempDir("tracker-terminal-");
  github = new FakeGitHub();
  await github.start();
  github.addRepo("octo", "app", "main", []);
  ssh = new FakeSshServer(path.join(temp.dir, "home"));
  await ssh.start();

  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  const env = {
    ...baseEnv(),
    DATA_DIR: path.join(temp.dir, "data"),
    GITHUB_TOKEN: github.token,
    GITHUB_API_URL: github.url,
    APP_PORT: String(port),
    VAULT_KEY: TEST_VAULT_KEY,
    APP_URL: baseUrl,
    AUTH_SECRET: TEST_AUTH_SECRET,
  };
  for (const user of [TEST_USER, SECOND]) assert.equal((await runUserCommand(env, ["add", user.email], `${user.password}\n`)).code, 0);
  const enabled = await runUserCommand(env, ["totp", TEST_USER.email]);
  const key = /authentification : ([A-Z2-7]+)/.exec(enabled.stdout)?.[1] ?? "";
  server = new TrackerServer(env);
  await waitFor("the server", () => fetch(`${baseUrl}/health`).then((r) => r.ok, () => false), (ok) => ok, 20_000);

  const post = (route: string, body: unknown, as = "") =>
    fetch(`${baseUrl}/api/auth/${route}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: baseUrl, Cookie: as }, body: JSON.stringify(body) });
  const pending = cookiesOf(await post("sign-in/email", TEST_USER));
  const verified = await post("two-factor/verify-totp", { code: totpCode(key) }, pending);
  assert.equal(verified.status, 200, await verified.clone().text());
  cookie = cookiesOf(verified);
  secondCookie = await signIn(baseUrl, SECOND);
  assert.equal((await call("POST", "repos", { repository: "octo/app", categoryId: null })).status, 200);
});

after(async () => {
  await server?.stop();
  await ssh?.stop();
  await github?.stop();
  temp?.cleanup();
});

test("a terminal needs an account with two-factor authentication, a server, and its tested connection", async () => {
  assert.equal((await call("GET", TERMINAL, undefined, "")).status, 401);
  assert.deepEqual((await call("GET", TERMINAL)).json, { blocker: "no_server", server: null, terminal: null, idleMinutes: IDLE_MINUTES });

  const created = await call("POST", "deploy-servers", { name: "Prod", host: "127.0.0.1", port: ssh.port, username: "deploy" });
  ({ id: serverId, publicKey } = created.json.server);
  assert.equal((await call("PUT", "repos/octo/app/deploy/server", { serverId })).status, 200);
  assert.equal((await call("GET", TERMINAL)).json.blocker, "untested");
  assert.equal((await call("POST", TERMINAL, SIZE)).status, 409);

  ssh.install(`restrict ${publicKey}`);
  assert.equal((await call("POST", `deploy-servers/${serverId}/test`)).status, 200);
  assert.equal((await call("GET", TERMINAL)).json.blocker, null);

  assert.equal((await call("GET", TERMINAL, undefined, secondCookie)).json.blocker, "two_factor");
  const refused = await call("POST", TERMINAL, SIZE, secondCookie);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /double authentification/);
});

test("a key line without pty refuses the terminal until the connection test rewrites it", async () => {
  ssh.install(`restrict ${publicKey}`);
  const refused = await call("POST", TERMINAL, SIZE);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /refuse le pseudo-terminal.*testez la connexion/);
  assert.equal((await call("POST", `deploy-servers/${serverId}/test`)).status, 200);
  assert.match(fs.readFileSync(ssh.keyFile, "utf-8"), /^restrict,pty,from="127\.0\.0\.1" /);
});

test("a page types in the shell, resizes it, and gets the past output back when it returns", async () => {
  const terminal = await open();
  assert.equal((await open()).id, terminal.id, "opening again gives the same session");
  assert.equal(terminal.address, `deploy@127.0.0.1:${ssh.port}`);

  const page = await openPage();
  page.type("echo sum=$((40 + 2))\n");
  await page.sees("sum=42");
  page.socket.send(JSON.stringify({ type: "resize", cols: 132, rows: 43 }));
  await waitFor("the resize", () => ssh.windows.at(-1), (size) => size?.cols === 132 && size.rows === 43, 10_000);
  page.socket.close();

  const back = await openPage();
  await back.sees("sum=42");
  back.type("exit\n");
  await waitFor("the end of the shell", () => back.closed, (reason) => reason !== null, 20_000);
  assert.match(back.closed!, /shell s'est terminé/);
  assert.equal((await call("GET", TERMINAL)).json.terminal, null);
  assert.equal((await call("POST", `${TERMINAL}/ticket`)).status, 404);
});

test("the stream refuses a reused ticket, another site, another account and a request without session", async () => {
  const { id } = await open();
  const ticket = async () => (await call("POST", `${TERMINAL}/ticket`)).json.ticket as string;
  const status = (value: string, headers?: Record<string, string>) => new Page(id, value, headers).handshake();

  assert.equal((await call("GET", TERMINAL, undefined, secondCookie)).json.terminal, null, "a session is only visible to its account");
  assert.equal((await call("POST", `${TERMINAL}/ticket`, undefined, secondCookie)).status, 404);

  const used = await ticket();
  const page = new Page(id, used);
  assert.equal(await page.handshake(), 101);
  assert.equal(await status(used), 403);
  assert.equal(await status("nope"), 403);
  assert.equal(await status(await ticket(), { Cookie: cookie, Origin: "https://evil.example" }), 403);
  assert.equal(await status(await ticket(), { Cookie: cookie }), 403);
  assert.equal(await status(await ticket(), { Origin: baseUrl }), 401);
  assert.equal(await status(await ticket(), { Cookie: secondCookie, Origin: baseUrl }), 403);

  const closed = await call("DELETE", TERMINAL);
  assert.equal(closed.json.terminal, null);
  await waitFor("the closing", () => page.closed, (reason) => reason === "Session fermée.", 10_000);
});

test("detaching the server or revoking its key closes the terminal; the log keeps who and where, never the content", async () => {
  await open();
  const detached = await openPage();
  detached.type("echo top-secret-content\n");
  await detached.sees("top-secret-content");
  assert.equal((await call("PUT", "repos/octo/app/deploy/server", { serverId: null })).status, 200);
  await waitFor("the closing", () => detached.closed, (reason) => /changé de serveur/.test(reason ?? ""), 10_000);

  assert.equal((await call("PUT", "repos/octo/app/deploy/server", { serverId })).status, 200);
  await open();
  const revoked = await openPage();
  const answer = await call("POST", `deploy-servers/${serverId}/key/revoke`);
  assert.equal(answer.status, 200, answer.json.error);
  await waitFor("the closing", () => revoked.closed, (reason) => /clé du serveur a été révoquée/.test(reason ?? ""), 10_000);
  assert.equal((await call("GET", TERMINAL)).json.blocker, "key_revoked");

  const log = server.stderr.join("");
  assert.match(log, /Terminal term-\w+ opened by admin@example\.com on deploy@127\.0\.0\.1:\d+ for octo\/app/);
  assert.match(log, /Terminal term-\w+ of admin@example\.com on \S+ closed: /);
  assert.doesNotMatch(log, /top-secret-content/);
});

test("a session without activity is closed after the idle delay; typing postpones it", async () => {
  const dataDir = path.join(temp.dir, "idle");
  fs.mkdirSync(dataDir);
  const servers = new DeployServerStore(dataDir, Buffer.from(TEST_VAULT_KEY, "base64"));
  const { id, publicKey } = servers.create({ name: "Idle", host: "127.0.0.1", port: ssh.port, username: "deploy" });
  ssh.install(keyLine(publicKey!));
  await servers.test(id);
  const store = { getRepo: () => ({ id: "octo/app", deployServerId: id }) } as unknown as Store;
  let now = 0;
  const terminals = new TerminalManager(store, servers, () => undefined, () => now);
  const account = { id: "a", email: "a@example.com", twoFactor: true };
  const terminal = await terminals.open(account, "octo/app", SIZE);
  let reason: string | null = null;
  terminals.attach(terminal.id, (message) => {
    if (message.type === "closed") reason = message.reason;
  });

  now = (IDLE_MINUTES - 1) * 60_000;
  terminals.write(terminal.id, ":\n");
  now += (IDLE_MINUTES - 1) * 60_000;
  terminals.closeIdle();
  assert.equal(terminals.find(account, "octo/app")?.id, terminal.id);
  now += 60_000;
  terminals.closeIdle();
  assert.equal(terminals.find(account, "octo/app"), null);
  assert.match(reason ?? "", /10 min sans activité/);
});
