import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import type { DeployBlocker, Deployment } from "../shared/schemas/deploy.schema.js";
import type { Repo } from "../shared/schemas/model.schema.js";
import { ConflictError } from "../src/core/errors.js";
import type { DeliveryTarget } from "../src/core/operations.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Point d'entrée compilé du paquet : `serve` lance le serveur, `mcp` le mode MCP. */
export const SERVER_ENTRY = path.resolve(__dirname, "../src/index.js");

/**
 * Projet npm vulnérable : lodash (corrigé par `npm audit fix`) et nth-check (corrigé seulement par `--force`).
 * Ses manifestes s'appellent `*.fixture.json`, invisibles de npm et de Dependabot ; `LocalRemotes.create` leur rend leur nom.
 */
export const VULNERABLE_FIXTURE = path.resolve(__dirname, "../../test/fixtures/vulnerable");

/** Même projet, nth-check en devDependency : un audit de production ne voit que lodash. */
export const VULNERABLE_DEV_FIXTURE = path.resolve(__dirname, "../../test/fixtures/vulnerable-dev");

/**
 * Workspace pnpm vulnérable : `packages/web` dépend de lodash (corrigé par
 * `pnpm audit --fix=update`) et de nth-check (correction majeure), et de
 * minimist en devDependency ; son `packageManager` demande pnpm 10, qui ne sait
 * plus auditer.
 */
export const VULNERABLE_PNPM_FIXTURE = path.resolve(__dirname, "../../test/fixtures/vulnerable-pnpm");

/**
 * Projet Composer vulnérable (PHP ^8.2) : guzzlehttp/psr7 2.4.0, corrigé dans
 * sa contrainte `^2.4`, et phpmailer/phpmailer épinglé en 5.2.27, qu'aucune
 * mise à jour ne corrige sans changer composer.json.
 */
export const VULNERABLE_COMPOSER_FIXTURE = path.resolve(__dirname, "../../test/fixtures/vulnerable-composer");

/** Crée un répertoire temporaire et renvoie sa fonction de suppression. */
export function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Port TCP libre attribué par le système. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** Vrai si le registre npm répond : `npm audit` en a besoin. */
export async function npmRegistryReachable(): Promise<boolean> {
  try {
    const response = await fetch("https://registry.npmjs.org/-/ping", { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Attend que `predicate` soit vrai, en le réévaluant toutes les 200 ms. */
export async function waitFor<T>(what: string, fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${what}. Last value: ${JSON.stringify(last)?.slice(0, 2000)}`);
}

/** Copie un dossier de fixture : `package.fixture.json` devient `package.json`, et de même pour tout `*.fixture.*`. */
function copyFixture(source: string, target: string): void {
  fs.cpSync(source, target, { recursive: true });
  if (!fs.statSync(target).isDirectory()) return;
  for (const entry of fs.readdirSync(target, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.includes(".fixture.")) continue;
    fs.renameSync(path.join(entry.parentPath, entry.name), path.join(entry.parentPath, entry.name.replace(".fixture.", ".")));
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Dépôts distants locaux, servis par `file://` : `<root>/<propriétaire>/<nom>.git`.
 * `serverUrl` remplace https://github.com dans les URL de clone.
 */
export class LocalRemotes {
  readonly root: string;
  readonly serverUrl: string;

  constructor(root: string) {
    this.root = root;
    this.serverUrl = pathToFileURL(root).href.replace(/\/+$/, "");
  }

  barePath(owner: string, name: string): string {
    return path.join(this.root, owner, `${name}.git`);
  }

  /** Crée le dépôt nu, avec un commit sur `branch` qui contient `files` (chemin relatif → dossier source copié). */
  create(owner: string, name: string, branch: string, files: Record<string, string>): void {
    const bare = this.barePath(owner, name);
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", branch]);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-remote-work-"));
    try {
      git(work, ["init", "-b", branch]);
      for (const [target, source] of Object.entries(files)) {
        copyFixture(source, path.join(work, target));
      }
      git(work, ["add", "-A"]);
      git(work, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", "commit", "-m", "initial"]);
      git(work, ["push", bare, `HEAD:refs/heads/${branch}`]);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Crée `branch` sur le dernier commit de `from`. */
  addBranch(owner: string, name: string, from: string, branch: string): void {
    git(this.barePath(owner, name), ["branch", branch, from]);
  }

  branches(owner: string, name: string): string[] {
    return git(this.barePath(owner, name), ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
      .split("\n")
      .filter((line) => line !== "");
  }

  /** Contenu d'un fichier sur une branche du dépôt nu. */
  show(owner: string, name: string, ref: string, file: string): string {
    return git(this.barePath(owner, name), ["show", `${ref}:${file}`]);
  }

  log(owner: string, name: string, ref: string): string {
    return git(this.barePath(owner, name), ["log", "--format=%an <%ae>|%s", ref]);
  }
}

export interface FakeAlert {
  number: number;
  severity: string;
  package: string;
  summary: string;
  createdAt?: string;
  scope?: "runtime" | "development";
}

interface FakeRepo {
  owner: string;
  name: string;
  defaultBranch: string;
  branches: string[];
  alerts: FakeAlert[];
  alertsStatus?: number;
}

/** Nombre d'alertes par page : petit, pour exercer la pagination par `Link`. */
const FAKE_PAGE_SIZE = 2;

/** Commit de tête d'une branche de la fausse API GitHub : stable pour un dépôt et une branche. */
export function fakeCommit(repoId: string, branch: string): string {
  return crypto.createHash("sha1").update(`${repoId}#${branch}`).digest("hex");
}

/** VAULT_KEY des serveurs lancés par les tests. */
export const TEST_VAULT_KEY = Buffer.alloc(32, 7).toString("base64");

/** AUTH_SECRET des serveurs lancés par les tests. */
export const TEST_AUTH_SECRET = "test-auth-secret-0123456789abcdefghijklmnop";

/** Compte de l'interface créé par les tests. */
export const TEST_USER = { email: "admin@example.com", password: "correct horse battery" };

/** Lance `user <args>` avec `stdin` sur l'entrée standard ; rend le code de sortie et les sorties. */
export function runUserCommand(env: Record<string, string | undefined>, args: string[], stdin = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER_ENTRY, "user", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

/** En-tête Cookie fait des cookies posés par `response`. */
export function cookiesOf(response: Response): string {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).filter((cookie) => !cookie.endsWith("=")).join("; ");
}

/** Code TOTP (RFC 6238, SHA-1, six chiffres, pas de 30 s) de la clé base32 `key`, comme le calcule une application d'authentification. */
export function totpCode(key: string, at = Date.now()): string {
  const bits = [...key.toUpperCase()].map((char) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = crypto.createHmac("sha1", secret).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Ouvre une session avec `TEST_USER` (ou `user`) ; rend l'en-tête Cookie à renvoyer. */
export async function signIn(baseUrl: string, user: { email: string; password: string } = TEST_USER): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify(user),
  });
  if (!response.ok) throw new Error(`Sign-in failed: HTTP ${response.status} ${await response.text()}`);
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}

/** Pull request de la fausse API GitHub ; `headSha` est le commit de sa branche, `mergeCommit` celui de son merge. */
export interface FakePull {
  repo: string;
  title: string;
  head: string;
  base: string;
  body: string;
  number: number;
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
  mergeCommit: string | null;
  createdAt: string;
}

/**
 * Fausse API GitHub : dépôts, alertes Dependabot paginées, utilisateur du token,
 * création de pull requests, qu'elle enregistre, liste et lecture des pull
 * requests, checks de leurs commits, et merge.
 */
export class FakeGitHub {
  readonly repos = new Map<string, FakeRepo>();
  readonly pulls: FakePull[] = [];
  /** Check runs de chaque commit, par SHA ; aucun pour un commit absent. */
  readonly checkRuns = new Map<string, { name: string; status: string; conclusion: string | null }[]>();
  /** Statuts de chaque commit, par SHA ; aucun pour un commit absent. */
  readonly statuses = new Map<string, { context: string; state: string }[]>();
  readonly token = "test-token";
  private server: http.Server | null = null;
  url = "";

  addRepo(owner: string, name: string, defaultBranch: string, alerts: FakeAlert[], branches: string[] = [defaultBranch]): void {
    this.repos.set(`${owner}/${name}`.toLowerCase(), { owner, name, defaultBranch, branches, alerts });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as net.AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.send(res, 401, { message: "Bad credentials" });
    const url = new URL(req.url ?? "/", this.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/user") {
      return this.send(res, 200, { login: "tracker-bot", id: 4242, name: "Tracker Bot" });
    }
    if (req.method === "GET" && url.pathname === "/user/repos") {
      const all = [...this.repos.values()].map((repo) => ({ full_name: `${repo.owner}/${repo.name}` }));
      const start = Number(url.searchParams.get("after") ?? "0");
      const next: Record<string, string> =
        start + FAKE_PAGE_SIZE < all.length ? { Link: `<${this.url}/user/repos?per_page=100&after=${start + FAKE_PAGE_SIZE}>; rel="next"` } : {};
      return this.send(res, 200, all.slice(start, start + FAKE_PAGE_SIZE), next);
    }
    if (parts[0] !== "repos" || parts.length < 3) return this.send(res, 404, { message: "Not Found" });
    const repo = this.repos.get(`${parts[1]}/${parts[2]}`.toLowerCase());
    if (!repo) return this.send(res, 404, { message: "Not Found" });

    if (req.method === "GET" && parts.length === 3) {
      return this.send(res, 200, { name: repo.name, full_name: `${repo.owner}/${repo.name}`, owner: { login: repo.owner }, default_branch: repo.defaultBranch });
    }
    if (req.method === "GET" && parts[3] === "branches" && parts.length === 5) {
      const branch = decodeURIComponent(parts[4]);
      if (!repo.branches.includes(branch)) return this.send(res, 404, { message: "Branch not found" });
      return this.send(res, 200, { name: branch, commit: { sha: fakeCommit(`${repo.owner}/${repo.name}`, branch) } });
    }
    if (req.method === "GET" && parts[3] === "branches") {
      return this.send(res, 200, repo.branches.map((branch) => ({ name: branch })));
    }
    if (req.method === "GET" && parts[3] === "dependabot" && parts[4] === "alerts") {
      if (repo.alertsStatus) return this.send(res, repo.alertsStatus, { message: "Dependabot alerts are disabled for this repository." });
      const start = Number(url.searchParams.get("after") ?? "0");
      const page = repo.alerts.slice(start, start + FAKE_PAGE_SIZE).map((alert) => ({
        number: alert.number,
        created_at: alert.createdAt ?? "2026-01-01T00:00:00Z",
        state: "open",
        html_url: `https://github.com/${repo.owner}/${repo.name}/security/dependabot/${alert.number}`,
        dependency: { package: { ecosystem: "npm", name: alert.package }, manifest_path: "package-lock.json", scope: alert.scope ?? "runtime" },
        security_advisory: { ghsa_id: `GHSA-${alert.number}`, summary: alert.summary, severity: alert.severity },
        security_vulnerability: { severity: alert.severity, vulnerable_version_range: "< 9", first_patched_version: { identifier: "9.0.0" } },
      }));
      const next: Record<string, string> = start + FAKE_PAGE_SIZE < repo.alerts.length ? { Link:`<${this.url}${url.pathname}?state=open&per_page=100&after=${start + FAKE_PAGE_SIZE}>; rel="next"` } : {};
      return this.send(res, 200, page, next);
    }
    const id = `${repo.owner}/${repo.name}`;
    if (req.method === "GET" && parts[3] === "commits" && parts[5] === "check-runs") {
      const runs = this.checkRuns.get(parts[4]) ?? [];
      return this.send(res, 200, { total_count: runs.length, check_runs: runs });
    }
    if (req.method === "GET" && parts[3] === "commits" && parts[5] === "status") {
      const statuses = this.statuses.get(parts[4]) ?? [];
      const state = statuses.some((s) => s.state === "failure" || s.state === "error") ? "failure" : statuses.length === 0 || statuses.some((s) => s.state === "pending") ? "pending" : "success";
      return this.send(res, 200, { state, total_count: statuses.length, statuses });
    }
    const pull = parts[3] === "pulls" && parts[4] ? this.pulls.find((candidate) => candidate.repo === id && candidate.number === Number(parts[4])) : undefined;
    if (req.method === "GET" && parts[3] === "pulls" && parts.length === 5) {
      if (!pull) return this.send(res, 404, { message: "Not Found" });
      return this.send(res, 200, { number: pull.number, state: pull.state, merged: pull.merged, head: { sha: pull.headSha, ref: pull.head }, merge_commit_sha: pull.mergeCommit });
    }
    if (req.method === "PUT" && parts[3] === "pulls" && parts[5] === "merge") {
      if (!pull) return this.send(res, 404, { message: "Not Found" });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      if (pull.state !== "open") return this.send(res, 405, { message: "Pull Request is not mergeable" });
      if (body.sha !== pull.headSha) return this.send(res, 409, { message: "Head branch was modified." });
      Object.assign(pull, { state: "closed", merged: true, mergeCommit: `merge-${pull.number}-${body.merge_method}` });
      return this.send(res, 200, { sha: pull.mergeCommit, merged: true, message: "Pull Request successfully merged" });
    }
    if (req.method === "GET" && parts[3] === "pulls") {
      const open = this.pulls.filter((pull) => pull.repo === id && pull.state === "open");
      return this.send(
        res,
        200,
        open.map((pull) => ({
          number: pull.number,
          html_url: `https://github.com/${id}/pull/${pull.number}`,
          created_at: pull.createdAt,
          head: { ref: pull.head, repo: { full_name: id } },
        }))
      );
    }
    if (req.method === "POST" && parts[3] === "pulls") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      const number = this.pulls.length + 1;
      const createdAt = new Date().toISOString();
      this.pulls.push({ repo: id, number, state: "open", merged: false, headSha: fakeCommit(id, body.head), mergeCommit: null, createdAt, ...body });
      return this.send(res, 201, { number, html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${number}`, created_at: createdAt });
    }
    return this.send(res, 404, { message: "Not Found" });
  }
}

/**
 * Faux déploiements du workflow automatique : `obstacle` est ce qui empêche de
 * déployer (un déploiement lancé malgré lui est refusé), `outcome` décide de
 * l'issue de chaque déploiement lancé, terminé aussitôt ; `started` liste les
 * dépôts déployés, dans l'ordre.
 */
export class FakeDeliveries implements DeliveryTarget {
  obstacle: DeployBlocker | null = null;
  outcome: { status: Deployment["status"]; error: string | null } = { status: "done", error: null };
  readonly started: string[] = [];
  private readonly deployments = new Map<string, Deployment>();

  blocker(_repo: Repo): DeployBlocker | null {
    return this.obstacle;
  }

  async start(repoId: string): Promise<Deployment> {
    if (this.obstacle) throw new ConflictError(`${repoId}: ${this.obstacle}`);
    this.started.push(repoId);
    const at = new Date().toISOString();
    const deployment: Deployment = {
      id: `dep-fake-${this.started.length}`,
      repoId,
      serverId: "srv",
      server: "preprod · deploy@host:22",
      branch: "main",
      commit: null,
      script: "true",
      status: "running",
      createdAt: at,
      updatedAt: at,
      endedAt: null,
      currentLine: null,
      exitCode: null,
      output: "",
      outputTruncated: false,
      cancelRequested: false,
      error: null,
    };
    this.deployments.set(deployment.id, { ...deployment, ...this.outcome, endedAt: at });
    return deployment;
  }

  async finished(id: string): Promise<Deployment> {
    return this.deployments.get(id)!;
  }

  async cancel(id: string): Promise<Deployment> {
    return this.deployments.get(id)!;
  }
}

/** Faux Podman des tests (voir fake-podman.ts), qui note ses appels dans `logFile`. */
export function fakeContainers(logFile: string): { command: string[] } {
  return { command: [process.execPath, path.resolve(__dirname, "fake-podman.js"), logFile] };
}

/** Appels reçus par le faux Podman, dans l'ordre. */
export function podmanCalls(logFile: string): { subcommand: string; args: string[]; image?: string; workdir?: string; env?: Record<string, string>; command?: string[]; containerfile?: string }[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf-8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

/**
 * Dossier qui contient un exécutable `podman` qui lance le faux Podman, à
 * placer en tête du PATH d'un serveur lancé par les tests ; null sous Windows,
 * où Node ne lance un script sans extension `.exe` qu'à travers un shell.
 */
export function fakePodmanBin(dir: string, logFile: string): string | null {
  if (process.platform === "win32") return null;
  fs.mkdirSync(dir, { recursive: true });
  const [node, script] = fakeContainers(logFile).command;
  fs.writeFileSync(path.join(dir, "podman"), `#!/bin/sh\nexec "${node}" "${script}" "${logFile}" "$@"\n`, { mode: 0o755 });
  return dir;
}

/** Faux Claude Code des tests : son comportement dépend du token reçu (voir fake-claude.ts). */
export const FAKE_CLAUDE = [process.execPath, path.resolve(__dirname, "fake-claude.js")];

export interface FakeTask {
  id: string;
  key: string;
  title: string;
  description: string;
  status: "todo" | "doing" | "review" | "done";
  parentKey: string | null;
  assigneeIds: string[];
  tags: string[];
}

export interface FakeComment {
  authorName: string;
  body: string;
  createdAt: string;
}

/**
 * Faux site organizer : l'API agent en lecture (`context`, `tasks/<clé>` avec
 * ses commentaires) avec l'enveloppe `{ text, data }`, et des écritures
 * simplifiées (création, sous-tâche, tags, assignations) qu'appelle le faux
 * Claude. Les commentaires de l'utilisateur s'ajoutent par `addComment`.
 */
export class FakeOrganizer {
  readonly token = "org-token";
  readonly owner = { id: "u-owner", name: "Matthieu Pin", email: "owner@example.com" };
  readonly tasks: FakeTask[] = [];
  readonly comments = new Map<string, FakeComment[]>();
  private server: http.Server | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as net.AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  /** Commentaire de l'utilisateur sur une tâche. */
  addComment(key: string, body: string): void {
    this.comments.set(key, [...(this.comments.get(key) ?? []), { authorName: this.owner.name, body, createdAt: new Date().toISOString() }]);
  }

  private find(ref: string): FakeTask | undefined {
    return this.tasks.find((task) => task.key === ref || task.id === ref);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.send(res, 401, { error: "Invalid agent token." });
    const parts = new URL(req.url ?? "/", this.url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "api" || parts[1] !== "agent") return this.send(res, 404, { error: "Not found." });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : null;
    const [, , resource, ref, sub] = parts;

    if (req.method === "GET" && resource === "context") {
      return this.send(res, 200, {
        text: "context",
        data: {
          space: { id: "s-1", name: "Maintenance", kind: "shared", keyPrefix: "MNT" },
          members: [{ ...this.owner, role: "owner" }, { id: "u-other", name: "Other", email: "other@example.com", role: "member" }],
          tasks: [],
          ideas: [],
        },
      });
    }
    if (resource !== "tasks") return this.send(res, 404, { error: "Not found." });
    if (req.method === "POST" && ref === undefined) {
      const task: FakeTask = {
        id: `t-${this.tasks.length + 1}`,
        key: `MNT-${this.tasks.length + 1}`,
        title: body.title,
        description: body.description ?? "",
        status: "todo",
        parentKey: body.parent ?? null,
        assigneeIds: [],
        tags: [],
      };
      this.tasks.push(task);
      return this.send(res, 200, { text: "created", data: { task } });
    }
    const task = this.find(ref);
    if (!task) return this.send(res, 404, { error: `Task ${ref} not found.` });
    if (req.method === "PUT" && sub === "assignees") task.assigneeIds = body.assignees;
    if (req.method === "PUT" && sub === "tags") task.tags = body.tags;
    return this.send(res, 200, { text: "task", data: { task, comments: this.comments.get(task.key) ?? [] } });
  }
}

/**
 * Serveur Dependabot Tracker compilé, lancé par `serve` avec l'environnement
 * fourni ; sa sortie d'erreur, où il journalise, est conservée pour les assertions.
 */
export class TrackerServer {
  private readonly child: ChildProcessWithoutNullStreams;
  readonly stderr: string[] = [];

  constructor(env: Record<string, string | undefined>) {
    this.child = spawn(process.execPath, [SERVER_ENTRY, "serve"], { env, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    this.child.stdout.resume();
    this.child.stderr.setEncoding("utf-8");
    this.child.stderr.on("data", (chunk: string) => this.stderr.push(chunk));
  }

  /** Arrête le serveur et attend la fin du processus. */
  async stop() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.child.kill("SIGTERM");
    await exited;
  }
}

/**
 * Client JSON-RPC minimal sur stdio : lance le mode MCP compilé avec
 * l'environnement fourni et associe chaque réponse à sa requête par `id`.
 */
export class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, (message: any) => void>();
  readonly stderr: string[] = [];
  readonly strayStdout: string[] = [];

  constructor(env: Record<string, string | undefined>) {
    this.child = spawn(process.execPath, [SERVER_ENTRY, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    this.child.stdout.setEncoding("utf-8");
    this.child.stdout.on("data", (chunk: string) => this.consume(chunk));
    this.child.stderr.setEncoding("utf-8");
    this.child.stderr.on("data", (chunk: string) => this.stderr.push(chunk));
  }

  private consume(chunk: string) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line !== "") {
        try {
          const message = JSON.parse(line);
          const resolve = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
          if (resolve) {
            this.pending.delete(message.id);
            resolve(message);
          }
        } catch {
          // Toute ligne non JSON-RPC sur stdout casse le protocole MCP : elle est conservée pour les assertions.
          this.strayStdout.push(line);
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  request(method: string, params?: unknown, timeoutMs = 20_000): Promise<any> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      this.child.stdin.write(payload);
    });
  }

  notify(method: string, params?: unknown) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  /** Handshake MCP : `initialize` puis `notifications/initialized`. */
  async initialize(clientName: string) {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1.0.0" } });
    this.notify("notifications/initialized");
  }

  async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<{ text: string; isError: boolean }> {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    return { text: result.content.map((entry: { text: string }) => entry.text).join("\n"), isError: result.isError === true };
  }

  /** Ferme stdin puis attend la fin du processus. */
  async stop() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }
}

/** Environnement du processus courant sans les variables qui exposent le serveur, fixent les répertoires, visent GitHub ou le serveur du mode MCP. */
export function baseEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "SERVER_URL",
    "AGENT_TOKEN",
    "PROXY_URL",
    "APP_PORT",
    "APP_URL",
    "AUTH_SECRET",
    "TRUSTED_PROXIES",
    "LISTEN_HOST",
    "DATA_DIR",
    "MCP_LOG_DIR",
    "GITHUB_TOKEN",
    "GITHUB_API_URL",
    "GITHUB_SERVER_URL",
    "VAULT_KEY",
  ]) {
    delete env[key];
  }
  return env;
}
