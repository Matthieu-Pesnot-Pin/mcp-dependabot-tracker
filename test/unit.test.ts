import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseRepoRef } from "../src/core/repo-ref.js";
import { nextPageUrl } from "../src/core/github.js";
import { parseAuditReport, parseNpmJson, readPackageLock, npm } from "../src/core/managers/npm.js";
import { detectProjects, diffLockfiles } from "../src/core/managers/index.js";
import { parsePnpmAudit, pnpmFacts, pnpmVersion, readPnpmLock } from "../src/core/managers/pnpm.js";
import { composerFacts, composerImage, parseComposerAudit, readComposerLock } from "../src/core/managers/composer.js";
import { phpVersionFor, satisfies } from "../src/core/managers/php-version.js";
import { installedDirs } from "../src/core/managers/index.js";
import { branchName, isTrackerBranch, mergeAuditScope } from "../src/core/operations.js";
import { runCommand } from "../src/core/commands.js";
import { MAX_SUGGESTIONS, searchRepositories } from "../shared/repo-search.js";
import { AuditAll } from "../src/core/audit-all.js";
import { ConflictError } from "../src/core/errors.js";
import { auditFindings, auditTargetRepos, cleanAudit, cleanProductionAudit, lastAudit, queuedRepos, operationSummary, pruneHandledAlerts, sortAlerts, sortRepos, staleRepos, trackerPullRequests, unfixablePackages } from "../src/core/repos.js";
import { Store } from "../src/core/store.js";
import { parseConnection, runSetupMcp, setupCommand } from "../src/cli/setup-mcp.js";
import { authenticateAgent, createAgentToken, listAgentTokens, revokeAgentToken } from "../src/core/agent-tokens.js";
import { crossSiteRejection, securityHeaders } from "../src/server/app.js";
import { Hono } from "hono";
import { readServerConfig } from "../src/core/server-config.js";
import { resolveCloneDir, resolveDataDir } from "../src/core/data-dir.js";
import { describeOperation } from "../src/tools/format.js";
import { assertSandboxAvailable } from "../src/core/sandbox.js";
import { assertContainersAvailable, imageId, projectDir, removeImage, runArgs, runInContainer } from "../src/core/containers.js";
import { toolsOf } from "../src/package-tools.js";
import { packagesServer } from "../src/core/repair.js";
import { organizerUrl } from "../src/core/organizer.js";
import { adoptEnvGitHubToken, encryptStoredTokens, readSettings, saveSettings, type SettingsChecks } from "../src/core/settings.js";
import { tokenExpiration } from "../src/core/github.js";
import { gitHubConfig, readGitHubServers } from "../src/core/config.js";
import type { Alert, Operation, Repo } from "../shared/schemas/model.schema.js";
import { DEFAULT_SETTINGS } from "../shared/schemas/settings.schema.js";
import { makeTempDir } from "./helpers.js";
import { appendOutput, deployGitVariables, OUTPUT_LIMIT, remoteWrapper, TraceReader } from "../src/core/deployments.js";
import { installCommand, keyLine, validateServerInput } from "../src/core/deploy-servers.js";
import { decryptSecret, encryptSecret, generateVaultKey, parseVaultKey } from "../src/core/vault.js";

function alert(number: number, severity: Alert["severity"], pkg: string, scope: Alert["scope"] = "runtime"): Alert {
  return { number, severity, ecosystem: "npm", package: pkg, manifestPath: "package-lock.json", summary: "s", url: "u", patchedVersion: null, createdAt: "2026-01-01T00:00:00.000Z", scope };
}

function repo(id: string, alerts: Alert[] = [], syncedAt: string | null = null): Repo {
  const [owner, name] = id.split("/");
  return { id, owner, name, defaultBranch: "main", branch: "main", categoryId: null, tags: [], addedAt: "2026-01-01T00:00:00.000Z", alerts, handledAlerts: [], pullRequests: [], syncedAt, syncError: null, deprecatedAt: null, queuedAt: null, deployPendingAt: null, deployServerId: null, deployScript: "", autoDeploy: false };
}

function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    id: "op-1",
    repoId: "octo/demo",
    kind: "fix",
    origin: "user",
    scope: "production",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    workDir: null,
    baseBranch: "main",
    cancelRequested: false,
    steps: { clone: "pending", audit: "pending", fix: "pending", repair: "pending", push: "pending" },
    projects: [],
    counts: { initial: null, afterFix: null, afterRepair: null },
    remaining: [],
    found: [],
    changes: [],
    commitMessage: "fix",
    branch: null,
    pullRequest: null,
    repair: null,
    delivery: null,
    error: null,
    log: [],
    ...overrides,
  };
}

test("parseRepoRef reads owner/name, web links and clone URLs", () => {
  assert.deepEqual(parseRepoRef("Imena/mcp-documentor"), { owner: "Imena", name: "mcp-documentor" });
  assert.deepEqual(parseRepoRef("https://github.com/Imena/mcp-documentor/security/dependabot"), { owner: "Imena", name: "mcp-documentor" });
  assert.deepEqual(parseRepoRef("https://github.com/Imena/repo.js.git"), { owner: "Imena", name: "repo.js" });
  assert.deepEqual(parseRepoRef("git@github.com:Imena/x_y.git"), { owner: "Imena", name: "x_y" });
  assert.throws(() => parseRepoRef("mcp-documentor"), /not a GitHub repository/);
  assert.throws(() => parseRepoRef("a/b c"), /not a GitHub repository/);
  assert.throws(() => parseRepoRef("owner/.."), /not a GitHub repository/);
});

test("searchRepositories ranks name prefixes first and caps the suggestions", () => {
  const repositories = ["Imena/mcp-design", "Imena/proxy-setup", "Other/old-mcp-tool", "Imena/mcp-telegram", "mcp-org/website"];
  assert.deepEqual(searchRepositories(repositories, "MCP"), ["Imena/mcp-design", "Imena/mcp-telegram", "mcp-org/website", "Other/old-mcp-tool"]);
  assert.deepEqual(searchRepositories(repositories, "imena/p"), ["Imena/proxy-setup"]);
  assert.deepEqual(searchRepositories(repositories, "  "), []);
  const many = Array.from({ length: 30 }, (_, index) => `o/repo-${String(index).padStart(2, "0")}`);
  assert.equal(searchRepositories(many, "repo").length, MAX_SUGGESTIONS);
});

test("nextPageUrl follows rel=next and stops without it", () => {
  assert.equal(nextPageUrl('<https://api.github.com/x?after=Y2>; rel="next", <https://api.github.com/x?before=Y1>; rel="prev"'), "https://api.github.com/x?after=Y2");
  assert.equal(nextPageUrl('<https://api.github.com/x?before=Y1>; rel="prev"'), null);
  assert.equal(nextPageUrl(null), null);
});

const REPORT = {
  auditReportVersion: 2,
  vulnerabilities: {
    lodash: { name: "lodash", severity: "high", fixAvailable: true },
    "nth-check": { name: "nth-check", severity: "high", fixAvailable: { name: "nth-check", version: "3.0.1", isSemVerMajor: true } },
    "css-select": { name: "css-select", severity: "moderate", fixAvailable: { name: "nth-check", version: "3.0.1", isSemVerMajor: true } },
    request: { name: "request", severity: "moderate", fixAvailable: false },
    dompurify: { name: "dompurify", severity: "low", fixAvailable: { name: "mermaid", version: "10.9.8", isSemVerMajor: false } },
  },
  metadata: {},
};

test("parseAuditReport classifies the fix npm proposes", () => {
  const vulnerabilities = parseAuditReport(REPORT, "gui");
  assert.deepEqual(
    vulnerabilities.map((v) => [v.project, v.name, v.severity, v.fix]),
    [
      ["gui", "lodash", "high", "available"],
      ["gui", "nth-check", "high", "major"],
      ["gui", "css-select", "moderate", "major"],
      ["gui", "request", "moderate", "none"],
      ["gui", "dompurify", "low", "available"],
    ]
  );
  assert.throws(() => parseAuditReport({ auditVersion: 1 }, ""), /auditReportVersion 2/);
});

test("parseNpmJson surfaces npm errors and non-JSON output", () => {
  assert.throws(() => parseNpmJson('{"error":{"summary":"This command requires an existing lockfile.","detail":"Try creating one first."}}', "", "npm audit"), /npm audit failed: This command requires an existing lockfile. Try creating one first./);
  assert.throws(() => parseNpmJson("npm ERR! boom", "stderr text", "npm audit"), /did not return JSON: stderr text/);
  assert.deepEqual(parseNpmJson('{"ok":1}', "", "npm"), { ok: 1 });
});

test("diffLockfiles lists changed, added and removed packages of a package-lock.json", () => {
  const before = readPackageLock(JSON.stringify({ packages: { "": { version: "1.0.0" }, "node_modules/a": { version: "1.0.0" }, "node_modules/b": { version: "2.0.0" }, "node_modules/c": { version: "1.0.0" } } }), "");
  const after = readPackageLock(JSON.stringify({ packages: { "": { version: "1.0.0" }, "node_modules/a": { version: "1.1.0" }, "node_modules/b": { version: "2.0.0" }, "node_modules/x/node_modules/d": { version: "3.0.0" } } }), "");
  assert.deepEqual(diffLockfiles(before, after, { path: "", manager: "npm" }), [
    { project: "", manager: "npm", name: "a", from: "1.0.0", to: "1.1.0" },
    { project: "", manager: "npm", name: "c", from: "1.0.0", to: null },
    { project: "", manager: "npm", name: "x/node_modules/d", from: null, to: "3.0.0" },
  ]);
  assert.throws(() => readPackageLock('{"lockfileVersion":1,"dependencies":{}}', "gui"), /gui\/package-lock.json has no "packages" section/);
});

test("the projects of a repository are the folders of the tracked lockfiles", () => {
  assert.deepEqual(detectProjects(["package-lock.json", "gui/package-lock.json", "gui/package.json", "README.md", "docs/package-lock.json.bak"]), [
    { path: "", manager: "npm" },
    { path: "gui", manager: "npm" },
  ]);
  assert.deepEqual(detectProjects(["web/pnpm-lock.yaml", "web/packages/a/package.json", "package-lock.json"]), [
    { path: "", manager: "npm" },
    { path: "web", manager: "pnpm" },
  ]);
  assert.deepEqual(detectProjects(["README.md"]), []);
});

const PNPM_REPORT = {
  advisories: {
    "1": { id: 1, module_name: "lodash", severity: "moderate", title: "ReDoS", url: "https://a/1", vulnerable_versions: "<4.17.21", patched_versions: ">=4.17.21", findings: [{ version: "4.17.20", paths: ["packages__web>lodash"], dev: false }] },
    "2": { id: 2, module_name: "lodash", severity: "high", title: "Injection", url: "https://a/2", vulnerable_versions: "<=4.17.23", patched_versions: ">=4.18.1", findings: [{ version: "4.17.20", paths: ["packages__web>lodash"], dev: false }] },
    GHSA: { id: "GHSA-x", module_name: "nth-check", severity: "high", title: "ReDoS", url: "https://a/3", vulnerable_versions: "<2.0.1", patched_versions: ">=2.0.1", findings: [{ version: "1.0.2", paths: ["packages__web>css-select>nth-check"], dev: false }] },
    "4": { id: 4, module_name: "request", severity: "critical", title: "SSRF", url: "https://a/4", vulnerable_versions: "*", patched_versions: null, findings: [{ version: "2.88.2", paths: ["request"], dev: true }] },
  },
  metadata: {},
};

test("a pnpm audit error report fails with the message of pnpm", () => {
  const report = { error: { code: "ERR_PNPM_AUDIT_NO_LOCKFILE", message: "No pnpm-lock.yaml found: Cannot audit a project without a lockfile" } };
  assert.throws(() => parsePnpmAudit(report, "web"), /pnpm audit failed for web\/pnpm-lock\.yaml: ERR_PNPM_AUDIT_NO_LOCKFILE No pnpm-lock\.yaml found/);
  assert.throws(() => parsePnpmAudit({ metadata: {} }, ""), /Unsupported pnpm audit report for pnpm-lock\.yaml/);
});

test("a pnpm audit report gives one vulnerability per package, with its worst severity and hardest fix", () => {
  assert.deepEqual(
    parsePnpmAudit(PNPM_REPORT, "web").map((v) => [v.project, v.manager, v.name, v.severity, v.fix]),
    [
      ["web", "pnpm", "lodash", "high", "available"],
      ["web", "pnpm", "nth-check", "high", "major"],
      ["web", "pnpm", "request", "critical", "none"],
    ]
  );
  const facts = pnpmFacts(PNPM_REPORT, "web") as any[];
  assert.deepEqual(facts[0].advisories.map((advisory: any) => advisory.patched), [">=4.17.21", ">=4.18.1"]);
  assert.deepEqual(facts[1].advisories[0].paths, ["packages__web>css-select>nth-check"]);
  assert.throws(() => parsePnpmAudit({ actions: [] }, ""), /expected an "advisories" object \(pnpm 11 or later\)/);
});

test("a pnpm-lock.yaml gives the versions of its packages; the pnpm of a project is the one of packageManager when it can audit", () => {
  const lock = [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      lodash:",
    "        specifier: ^4.17.20",
    "        version: 4.17.20",
    "",
    "packages:",
    "",
    "  '@babel/core@7.24.0':",
    "    resolution: {integrity: sha512-x}",
    "",
    "  lodash@4.17.20:",
    "    resolution: {integrity: sha512-y}",
    "",
    "  lodash@3.10.1:",
    "    resolution: {integrity: sha512-z}",
    "",
    "snapshots:",
    "",
    "  lodash@4.17.20: {}",
  ].join("\n");
  assert.deepEqual(readPnpmLock(lock, ""), { "@babel/core": "7.24.0", lodash: "3.10.1, 4.17.20" });
  assert.throws(() => readPnpmLock("lockfileVersion: '6.0'\n", "web"), /web\/pnpm-lock.yaml has lockfile version 6.0: version 9/);
  assert.equal(pnpmVersion({ packageManager: "pnpm@12.1.0+sha512.abc" }), "12.1.0");
  assert.equal(pnpmVersion({ packageManager: "pnpm@11" }), "11");
  assert.equal(pnpmVersion({ packageManager: "pnpm@10.11.0" }), "11", "pnpm 10 cannot audit any more");
  assert.equal(pnpmVersion({ packageManager: "yarn@4.0.0" }), "11");
  assert.equal(pnpmVersion({}), "11");
});

const COMPOSER_REPORT = {
  advisories: {
    "phpmailer/phpmailer": { "0": { title: "RCE", cve: "CVE-1", link: "https://a/1", severity: "high", affectedVersions: "<6.1.6" }, "2": { title: "XSS", cve: null, link: null, severity: null, affectedVersions: "<6.5.0" } },
    "guzzlehttp/psr7": [{ title: "CRLF", cve: "CVE-2", link: "https://a/2", severity: "medium", affectedVersions: "<2.12.1" }],
  },
  abandoned: {},
};

test("a composer audit report gives one vulnerability per package, whether PHP wrote its advisories as a list or an object", () => {
  assert.deepEqual(
    parseComposerAudit(COMPOSER_REPORT, "api").map((v) => [v.project, v.manager, v.name, v.severity, v.fix]),
    [
      ["api", "composer", "guzzlehttp/psr7", "moderate", "unknown"],
      ["api", "composer", "phpmailer/phpmailer", "high", "unknown"],
    ]
  );
  assert.deepEqual(parseComposerAudit({ advisories: [], abandoned: [] }, ""), [], "PHP writes an empty object as []");
  const facts = composerFacts(COMPOSER_REPORT, "api", { "phpmailer/phpmailer": "v5.2.27" }) as any[];
  assert.equal(facts[1].installed, "v5.2.27");
  assert.deepEqual(facts[1].advisories.map((advisory: any) => advisory.affectedVersions), ["<6.1.6", "<6.5.0"]);
  assert.throws(() => parseComposerAudit({}, "api"), /Unsupported composer audit report for api\/composer.lock/);
  const lock = JSON.stringify({ packages: [{ name: "a/b", version: "1.0.0" }], "packages-dev": [{ name: "c/d", version: "v2.1.0" }] });
  assert.deepEqual(readComposerLock(lock, ""), { "a/b": "1.0.0", "c/d": "v2.1.0" });
  assert.throws(() => readComposerLock("{}", "api"), /api\/composer.lock has no "packages" list/);
  assert.deepEqual(installedDirs({ path: "api", manager: "composer" }), ["api/vendor"]);
  assert.deepEqual(installedDirs({ path: "", manager: "npm" }), []);
});

test("the PHP image of a Composer project follows config.platform.php, else the oldest version that require.php accepts", () => {
  assert.equal(phpVersionFor({ config: { platform: { php: "8.3.12" } }, require: { php: "^8.2" } }), "8.3");
  assert.equal(phpVersionFor({ require: { php: "^8.1" } }), "8.2");
  assert.equal(phpVersionFor({ require: { php: ">=8.3 <8.5" } }), "8.3");
  assert.equal(phpVersionFor({ require: { php: "~8.4.0" } }), "8.4");
  assert.equal(phpVersionFor({ require: { php: "8.4.*" } }), "8.4");
  assert.equal(phpVersionFor({ require: { php: "^7.4 || ^8.3" } }), "8.3");
  assert.equal(phpVersionFor({ require: { php: ">=8.2.10" } }), "8.2");
  assert.equal(phpVersionFor({ require: { php: "8.3 - 8.4" } }), "8.3");
  assert.equal(phpVersionFor({}), "8.5", "without any constraint, the most recent PHP");
  assert.throws(() => phpVersionFor({ require: { php: "^7.4" } }), /requires PHP \^7\.4: the official PHP images cover 8\.2, 8\.3, 8\.4, 8\.5/);
  assert.throws(() => phpVersionFor({ config: { platform: { php: "8.1.0" } } }), /config\.platform\.php to 8\.1\.0/);
  assert.equal(satisfies([8, 2, 0], ">=8.1,<8.3"), true);
  assert.equal(satisfies([8, 3, 0], ">=8.1,<8.3"), false);
  assert.equal(satisfies([8, 2, 5], "8.2.5"), true);
  assert.equal(satisfies([8, 2, 4], "8.2.5"), false);
  assert.equal(composerImage("8.4").name, "localhost/mcp-dependabot-tracker/composer:php8.4");
  assert.match(composerImage("8.4").containerfile!, /^FROM docker\.io\/library\/php:8\.4-cli$/m);
});

test("the Composer tools of Claude update the lockfile only for named packages, and never run scripts or plugins while auditing", () => {
  assert.deepEqual(toolArgs("composer_update_lock", { project: "api", packages: ["guzzlehttp/psr7"] }, "all"), [
    "update", "guzzlehttp/psr7", "--with-all-dependencies", "--no-install", "--no-scripts", "--no-plugins", "--no-audit", "--ignore-platform-req=ext-*",
  ]);
  assert.throws(() => toolArgs("composer_update_lock", { project: "api", packages: [] }, "all"), /non-empty list/);
  assert.throws(() => toolArgs("composer_update_lock", { project: "api", packages: ["--global"] }, "all"), /package or script name/);
  assert.deepEqual(toolArgs("composer_audit", { project: "api" }, "production"), ["audit", "--locked", "--no-dev", "--no-scripts", "--no-plugins"]);
  assert.deepEqual(toolArgs("composer_why", { project: "api", package: "psr/http-message" }, "all"), ["depends", "--locked", "--tree", "psr/http-message"]);
});

test("commands run without the secrets of the server in their environment", async () => {
  const secrets = ["GITHUB_TOKEN", "VAULT_KEY", "AUTH_SECRET"];
  const previous = secrets.map((name) => process.env[name]);
  for (const name of secrets) process.env[name] = "secret-value";
  try {
    const result = await runCommand("git", ["-c", "alias.showsecrets=!echo secrets=[$GITHUB_TOKEN$VAULT_KEY$AUTH_SECRET] path=[${PATH:+set}]", "showsecrets"], { cwd: process.cwd() });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "secrets=[] path=[set]");
  } finally {
    secrets.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
});

test("the security headers send HSTS with an https address only", async () => {
  const hsts = async (appUrl: string) => {
    const app = new Hono();
    app.use("*", securityHeaders(appUrl));
    app.get("/", (c) => c.text("ok"));
    return (await app.request("/")).headers.get("strict-transport-security");
  };
  assert.equal(await hsts("https://deps.example.com"), "max-age=31536000; includeSubDomains");
  assert.equal(await hsts("http://localhost:4700"), null);
});

test("the data directory is created for the account of the server alone", { skip: process.platform === "win32" ? "Windows has no POSIX modes" : false }, () => {
  const temp = makeTempDir("data-dir-");
  const previous = process.env.DATA_DIR;
  try {
    const existing = path.join(temp.dir, "existing");
    fs.mkdirSync(existing, { mode: 0o755 });
    fs.chmodSync(existing, 0o755);
    for (const dir of [existing, path.join(temp.dir, "new", "nested")]) {
      process.env.DATA_DIR = dir;
      assert.equal(resolveDataDir(), dir);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    }
    const store = new Store(existing);
    store.createCategory("Web");
    assert.equal(fs.statSync(path.join(existing, "repos.json")).mode & 0o777, 0o600);
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    temp.cleanup();
  }
});

test("resolveDataDir requires DATA_DIR, creates it, and resolveCloneDir creates its clones subfolder", () => {
  const temp = makeTempDir("data-dir-");
  const previous = process.env.DATA_DIR;
  try {
    for (const blank of [undefined, "", "   "]) {
      if (blank === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = blank;
      assert.throws(() => resolveDataDir(), /DATA_DIR is not set/);
    }
    const dir = path.join(temp.dir, "new", "nested");
    process.env.DATA_DIR = `  ${dir}  `;
    assert.equal(resolveDataDir(), dir);
    assert.ok(fs.statSync(dir).isDirectory());
    const clones = resolveCloneDir(dir);
    assert.equal(clones, path.join(dir, "clones"));
    assert.ok(fs.statSync(clones).isDirectory());
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    temp.cleanup();
  }
});

test("branchName encodes the local date and time down to the second", () => {
  assert.equal(branchName(new Date(2026, 9, 28, 14, 32, 5)), "fix/deps-audit-2026-10-28-143205");
  assert.equal(isTrackerBranch("fix/deps-audit-2026-10-28-143205"), true);
});

test("trackerPullRequests keeps the open pull requests of the tracker's own branches", () => {
  const pull = (number: number, branch: string, headRepo: string | null = "Octo/Demo") => ({ number, url: `u${number}`, branch, headRepo, createdAt: "2026-01-01T00:00:00Z" });
  assert.equal(isTrackerBranch("fix/npm-audit-2026-10-28-143205"), true);
  assert.equal(isTrackerBranch("fix/npm-audit-manual"), false);
  const kept = trackerPullRequests("octo/demo", [
    pull(9, "fix/npm-audit-2026-10-28-143205"),
    pull(3, "fix/npm-audit-2026-10-01-090000"),
    pull(4, "feature/login"),
    pull(5, "fix/npm-audit-2026-10-02-090000", "someone/demo"),
    pull(6, "fix/npm-audit-2026-10-03-090000", null),
  ]);
  assert.deepEqual(kept, [
    { number: 3, url: "u3", branch: "fix/npm-audit-2026-10-01-090000", createdAt: "2026-01-01T00:00:00Z" },
    { number: 9, url: "u9", branch: "fix/npm-audit-2026-10-28-143205", createdAt: "2026-01-01T00:00:00Z" },
  ]);
});

test("repositories sort by worst severity, then alert count; alerts by severity then package", () => {
  const views = [
    { repo: repo("o/clean") },
    { repo: repo("o/high", [alert(1, "high", "a"), alert(2, "high", "b"), alert(3, "low", "c")]) },
    { repo: repo("o/critical", [alert(1, "critical", "a")]) },
    { repo: repo("o/high-one", [alert(1, "high", "a")]) },
  ];
  assert.deepEqual(sortRepos(views).map((view) => view.repo.id), ["o/critical", "o/high", "o/high-one", "o/clean"]);
  assert.deepEqual(sortAlerts([alert(3, "low", "z"), alert(1, "critical", "b"), alert(2, "critical", "a")]).map((a) => a.number), [2, 1, 3]);
});

test("cleanAudit reports an audit without vulnerability on the default branch, newer than every alert in its scope", () => {
  const alerted = repo("octo/demo", [alert(1, "high", "lodash")]);
  const clean = (overrides: Partial<Operation> = {}) =>
    operation({ status: "done", createdAt: "2026-03-01T10:00:00.000Z", steps: { clone: "done", audit: "done", fix: "skipped", repair: "skipped", push: "skipped" }, counts: { initial: 0, afterFix: null, afterRepair: null }, ...overrides });
  const stamp = { at: "2026-03-01T10:00:00.000Z", scope: "production" };

  assert.deepEqual(cleanAudit(alerted, [clean()]), stamp);
  assert.equal(cleanAudit(repo("octo/demo"), [clean()]), null, "no alert, nothing to explain");
  assert.equal(cleanAudit(alerted, [clean({ counts: { initial: 2, afterFix: 0, afterRepair: null } })]), null, "the audit found vulnerabilities");
  assert.equal(cleanAudit(alerted, [clean({ baseBranch: "develop" })]), null, "Dependabot only covers the default branch");
  const newer = repo("octo/demo", [alert(1, "high", "lodash"), { ...alert(2, "critical", "tar"), createdAt: "2026-03-02T08:00:00.000Z" }]);
  assert.equal(cleanAudit(newer, [clean()]), null, "an alert emitted after the audit");
  const running = operation({ id: "op-2", createdAt: "2026-03-03T10:00:00.000Z", steps: { clone: "running", audit: "pending", fix: "pending", repair: "pending", push: "pending" } });
  assert.deepEqual(cleanAudit(alerted, [running, clean()]), stamp, "an operation still auditing does not count");
  const dirty = clean({ id: "op-3", createdAt: "2026-03-04T10:00:00.000Z", counts: { initial: 1, afterFix: 1, afterRepair: null } });
  assert.equal(cleanAudit(alerted, [dirty, clean()]), null, "the latest audit decides");

  const development = repo("octo/demo", [alert(1, "high", "lodash"), { ...alert(2, "critical", "vite", "development"), createdAt: "2026-03-02T08:00:00.000Z" }]);
  assert.deepEqual(cleanAudit(development, [clean()]), stamp, "a production audit leaves the alerts on development dependencies aside");
  assert.equal(cleanAudit(development, [clean({ scope: "all" })]), null, "an audit of every dependency answers for them too");
  assert.equal(cleanAudit(repo("octo/demo", [alert(2, "critical", "vite", "development")]), [clean()]), null, "no alert in the scope of the audit");
  assert.deepEqual(cleanAudit(repo("octo/demo", [alert(1, "high", "lodash", null)]), [clean()]), stamp, "an alert of unknown scope counts as a production one");
});

test("cleanProductionAudit reports a clean production audit of the default branch when every alert is on a development dependency", () => {
  const devOnly = repo("octo/demo", [alert(1, "high", "vite", "development")]);
  const clean = (overrides: Partial<Operation> = {}) =>
    operation({ status: "done", createdAt: "2026-03-01T10:00:00.000Z", steps: { clone: "done", audit: "done", fix: "skipped", repair: "skipped", push: "skipped" }, counts: { initial: 0, afterFix: null, afterRepair: null }, ...overrides });
  const stamp = { at: "2026-03-01T10:00:00.000Z", scope: "production" };

  assert.deepEqual(cleanProductionAudit(devOnly, [clean()]), stamp);
  assert.equal(cleanProductionAudit(repo("octo/demo"), [clean()]), null, "no alert, nothing to explain");
  assert.equal(cleanProductionAudit(repo("octo/demo", [alert(1, "high", "vite", "development"), alert(2, "high", "lodash")]), [clean()]), null, "an alert on a production dependency");
  assert.equal(cleanProductionAudit(devOnly, [clean({ scope: "all" })]), null, "an audit of every dependency");
  assert.equal(cleanProductionAudit(devOnly, [clean({ baseBranch: "develop" })]), null, "Dependabot only covers the default branch");
  assert.equal(cleanProductionAudit(devOnly, [clean({ counts: { initial: 1, afterFix: 1, afterRepair: null } })]), null, "the audit found vulnerabilities");
});

test("auditFindings reports what the latest audit of the default branch found while Dependabot reports nothing", () => {
  const audited = (overrides: Partial<Operation> = {}) =>
    operation({
      status: "done",
      createdAt: "2026-03-01T10:00:00.000Z",
      steps: { clone: "done", audit: "done", fix: "skipped", repair: "skipped", push: "skipped" },
      counts: { initial: 2, afterFix: null, afterRepair: null },
      found: [
        { project: "", manager: "npm", name: "lodash", severity: "moderate", fix: "available" },
        { project: "", manager: "npm", name: "tar", severity: "high", fix: "none" },
      ],
      ...overrides,
    });
  const quiet = repo("octo/demo");
  assert.deepEqual(auditFindings(quiet, [audited()]), { at: "2026-03-01T10:00:00.000Z", scope: "production", count: 2, severity: "high" });
  const development = repo("octo/demo", [alert(1, "high", "vite", "development")]);
  assert.equal(auditFindings(development, [audited()])?.count, 2, "Dependabot only reports development dependencies, out of a production audit");
  assert.equal(auditFindings(development, [audited({ scope: "all" })]), null, "Dependabot reports alerts in the scope of the audit");
  assert.equal(auditFindings(repo("octo/demo", [alert(1, "high", "lodash")]), [audited()]), null, "Dependabot reports alerts");
  assert.equal(auditFindings(quiet, [audited({ found: [], counts: { initial: 0, afterFix: null, afterRepair: null } })]), null, "a clean audit");
  const develop = audited({ id: "op-2", createdAt: "2026-03-02T10:00:00.000Z", baseBranch: "develop", found: [] });
  assert.deepEqual(auditFindings(quiet, [develop, audited()])?.count, 2, "an audit of another branch does not count");
  const fixed = audited({ id: "op-3", kind: "fix", createdAt: "2026-03-03T10:00:00.000Z", remaining: [] });
  assert.deepEqual(auditFindings(quiet, [fixed])?.severity, "high", "a fix reports what its first audit found");
  const views = [{ repo: repo("o/alerted", [alert(1, "medium", "a")]) }, { repo: quiet, auditFindings: auditFindings(quiet, [audited()]) }, { repo: repo("o/clean") }];
  assert.deepEqual(sortRepos(views).map((view) => view.repo.id), ["octo/demo", "o/alerted", "o/clean"]);
});

test("lastAudit sums up the latest audit, whatever its branch", () => {
  const audited = (overrides: Partial<Operation> = {}) =>
    operation({
      status: "done",
      createdAt: "2026-03-01T10:00:00.000Z",
      steps: { clone: "done", audit: "done", fix: "skipped", repair: "skipped", push: "skipped" },
      found: [
        { project: "", manager: "npm", name: "lodash", severity: "moderate", fix: "available" },
        { project: "", manager: "npm", name: "tar", severity: "high", fix: "none" },
      ],
      ...overrides,
    });
  assert.equal(lastAudit([]), null, "no audit");
  assert.deepEqual(lastAudit([audited()]), { at: "2026-03-01T10:00:00.000Z", scope: "production", branch: "main", afterFix: false, count: 2, severity: "high" });
  const develop = audited({ id: "op-2", createdAt: "2026-03-02T10:00:00.000Z", baseBranch: "develop", found: [] });
  assert.deepEqual(lastAudit([develop, audited()]), { at: "2026-03-02T10:00:00.000Z", scope: "production", branch: "develop", afterFix: false, count: 0, severity: null });
  const running = audited({ id: "op-3", status: "running", steps: { clone: "done", audit: "running", fix: "pending", repair: "pending", push: "pending" } });
  assert.equal(lastAudit([running, audited()])?.count, 2, "an audit still running does not count");
  const fixed = audited({
    id: "op-4",
    kind: "fix",
    updatedAt: "2026-03-01T10:20:00.000Z",
    remaining: [{ project: "", manager: "npm", name: "tar", severity: "low", fix: "none" }],
    branch: "fix/npm-audit-2026-03-01-100000",
    pullRequest: { number: 12, url: "https://github.com/octo/demo/pull/12" },
  });
  assert.deepEqual(
    lastAudit([fixed]),
    { at: "2026-03-01T10:20:00.000Z", scope: "production", branch: "fix/npm-audit-2026-03-01-100000", afterFix: true, count: 1, severity: "low" },
    "a fix that opened a pull request reports the audit after its fixes"
  );
  assert.equal(lastAudit([{ ...fixed, pullRequest: null }])?.count, 2, "a fix without pull request changed nothing on GitHub");
});

test("mergeAuditScope audits a merge on the scope of the fix that opened the pull request", () => {
  const fix = (id: string, number: number, scope: Operation["scope"]) => operation({ id, status: "done", scope, pullRequest: { number, url: `https://github.com/octo/demo/pull/${number}` } });
  const operations = [fix("op-3", 14, "production"), fix("op-2", 12, "all"), operation({ id: "op-1", status: "done", scope: "production" })];
  assert.equal(mergeAuditScope(operations, [12]), "all");
  assert.equal(mergeAuditScope(operations, [12, 14]), "production", "the most recent fix wins");
  assert.equal(mergeAuditScope(operations, [99]), "production", "a pull request opened by no recorded operation");
});

test("AuditAll audits three repositories at a time and reports those skipped or failed", async () => {
  let running = 0;
  let peak = 0;
  const scopes = new Set<string>();
  const audit = async (repoId: string, scope: Operation["scope"]): Promise<Operation> => {
    scopes.add(scope);
    if (repoId === "o/busy") throw new ConflictError("An operation is already in progress");
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return operation({ repoId, status: repoId === "o/broken" ? "failed" : "done", error: repoId === "o/broken" ? "No package-lock.json" : null });
  };
  const errors: string[] = [];
  const auditAll = new AuditAll(audit, (message) => errors.push(message));
  assert.equal(auditAll.status(), null);
  const ids = ["o/a", "o/busy", "o/b", "o/broken", "o/c", "o/d"];
  const started = auditAll.start(ids, "all", { kind: "all" });
  assert.deepEqual([started.running, started.scope, started.target, started.total, started.done], [true, "all", { kind: "all" }, 6, 0]);
  assert.throws(() => auditAll.start(ids, "production", { kind: "all" }), /already running/);
  await auditAll.finished();
  const done = auditAll.status()!;
  assert.equal(done.running, false);
  assert.equal(done.done, 6);
  assert.ok(done.finishedAt);
  assert.deepEqual(done.skipped, ["o/busy"]);
  assert.deepEqual(done.failed, [{ repoId: "o/broken", error: "No package-lock.json" }]);
  assert.equal(peak, 3);
  assert.deepEqual([...scopes], ["all"]);
  assert.deepEqual(errors, []);
});

test("a mark of an alert fixed by hand drops when that alert closes or its package gets a newer alert", () => {
  const mark = (number: number, pkg: string) => ({ number, package: pkg, markedAt: "2026-03-01T10:00:00.000Z" });
  const xlsx = alert(1, "high", "xlsx");
  const lodash = alert(2, "high", "lodash");
  const marks = [mark(1, "xlsx"), mark(2, "lodash")];

  assert.deepEqual(pruneHandledAlerts(marks, [xlsx, lodash]), marks);
  assert.deepEqual(pruneHandledAlerts(marks, [lodash]).map((kept) => kept.number), [2], "a closed alert loses its mark");
  const newXlsx = { ...alert(3, "critical", "xlsx"), createdAt: "2026-03-05T00:00:00.000Z" };
  assert.deepEqual(pruneHandledAlerts(marks, [xlsx, lodash, newXlsx]).map((kept) => kept.number), [2], "only the package of the new alert loses its marks");
  const olderXlsx = { ...alert(4, "low", "xlsx"), createdAt: "2026-02-01T00:00:00.000Z" };
  assert.deepEqual(pruneHandledAlerts(marks, [xlsx, lodash, olderXlsx]), marks, "an alert emitted before the mark changes nothing");
});

test("unfixablePackages lists the packages without a published fix from the latest audit, except those fixed by hand", () => {
  const audited = operation({
    status: "done",
    steps: { clone: "done", audit: "done", fix: "done", repair: "skipped", push: "skipped" },
    remaining: [
      { project: "", manager: "npm", name: "xlsx", severity: "high", fix: "none" },
      { project: "gui", manager: "npm", name: "xlsx", severity: "high", fix: "none" },
      { project: "", manager: "npm", name: "nth-check", severity: "high", fix: "major" },
      { project: "", manager: "npm", name: "abc", severity: "low", fix: "none" },
    ],
  });
  const target = repo("octo/demo", [alert(1, "high", "xlsx")]);
  assert.deepEqual(unfixablePackages(target, [audited]), ["abc", "xlsx"]);
  assert.deepEqual(unfixablePackages({ ...target, handledAlerts: [{ number: 1, package: "xlsx", markedAt: "2026-03-01T10:00:00.000Z" }] }, [audited]), ["abc"]);
  assert.deepEqual(unfixablePackages(target, []), []);
});

test("Store tracks repositories, refuses a duplicate and a second active operation", () => {
  const temp = makeTempDir("tracker-store-");
  try {
    const store = new Store(temp.dir);
    store.addRepo(repo("Octo/Demo"));
    assert.throws(() => store.addRepo(repo("octo/demo")), /already tracked/);
    assert.equal(store.getRepo("OCTO/demo").id, "Octo/Demo");
    store.updateRepo("octo/demo", (current) => ({ ...current, branch: "develop" }));
    assert.equal(store.getRepo("Octo/Demo").branch, "develop");

    store.createOperation(operation({ id: "op-a", repoId: "Octo/Demo", status: "running" }));
    assert.throws(() => store.createOperation(operation({ id: "op-b", repoId: "Octo/Demo" })), /already in progress/);
    assert.throws(() => store.removeRepo("Octo/Demo"), /cancel it before removing/);
    store.updateOperation("op-a", (current) => ({ ...current, status: "cancelled" }));
    store.removeRepo("Octo/Demo");
    assert.equal(store.listRepos().length, 0);
    assert.throws(() => store.getOperation("op-a"), /not found/);
    assert.throws(() => store.getOperation("../evil"), /not found/);
  } finally {
    temp.cleanup();
  }
});

test("Store reads a repository saved without a chosen branch as analysing its default branch", () => {
  const temp = makeTempDir("tracker-branch-");
  try {
    const saved = { ...repo("octo/demo"), defaultBranch: "master" } as Partial<Repo>;
    delete saved.branch;
    delete saved.pullRequests;
    fs.writeFileSync(path.join(temp.dir, "repos.json"), JSON.stringify({ repos: [saved] }));
    const store = new Store(temp.dir);
    assert.equal(store.getRepo("octo/demo").branch, "master");
    assert.deepEqual(store.getRepo("octo/demo").pullRequests, []);
  } finally {
    temp.cleanup();
  }
});

test("Store keeps categories unique by name and frees their repositories when deleted", () => {
  const temp = makeTempDir("tracker-categories-");
  try {
    const { createdAt: _createdAt, ...undated } = alert(1, "high", "lodash");
    fs.writeFileSync(path.join(temp.dir, "repos.json"), JSON.stringify({ repos: [{ ...repo("octo/demo", [undated as Alert], "2026-02-01T00:00:00.000Z"), categoryId: undefined }] }));
    const store = new Store(temp.dir);
    assert.equal(store.getRepo("octo/demo").categoryId, null);
    assert.equal(store.getRepo("octo/demo").alerts[0].createdAt, "2026-02-01T00:00:00.000Z");
    assert.deepEqual(store.getRepo("octo/demo").handledAlerts, []);
    assert.deepEqual(store.listCategories(), []);

    const tools = store.createCategory("  Outils ");
    assert.equal(tools.name, "Outils");
    assert.throws(() => store.createCategory("outils"), /already exists/);
    const mcp = store.createCategory("MCP");
    assert.throws(() => store.renameCategory(mcp.id, "OUTILS"), /already exists/);
    assert.equal(store.renameCategory(mcp.id, "mcp").name, "mcp");
    assert.deepEqual(store.listCategories().map((category) => category.name), ["mcp", "Outils"]);

    store.updateRepo("octo/demo", (current) => ({ ...current, categoryId: tools.id }));
    assert.throws(() => store.updateRepo("octo/demo", (current) => ({ ...current, categoryId: "missing" })), /does not exist/);
    assert.throws(() => store.addRepo({ ...repo("octo/other"), categoryId: "missing" }), /does not exist/);
    store.deleteCategory(tools.id);
    assert.equal(store.getRepo("octo/demo").categoryId, null);
    assert.throws(() => store.deleteCategory(tools.id), /does not exist/);
  } finally {
    temp.cleanup();
  }
});

test("Store fails the operations a stop of the server interrupted and deletes their clone", () => {
  const temp = makeTempDir("tracker-interrupted-");
  try {
    const store = new Store(temp.dir);
    store.addRepo(repo("octo/demo"));
    const workDir = path.join(temp.dir, "clone");
    fs.mkdirSync(workDir);
    store.createOperation(operation({ id: "op-done", status: "done", createdAt: "2025-12-01T00:00:00.000Z" }));
    store.createOperation(operation({ id: "op-cut", workDir, steps: { clone: "done", audit: "running", fix: "pending", repair: "pending", push: "pending" } }));
    const [failed, ...others] = store.failInterruptedOperations();
    assert.deepEqual(others, []);
    assert.equal(failed.id, "op-cut");
    assert.equal(failed.status, "failed");
    assert.equal(failed.steps.audit, "failed");
    assert.equal(failed.workDir, null);
    assert.match(failed.error ?? "", /Interrupted: the server stopped/);
    assert.equal(fs.existsSync(workDir), false);
    assert.equal(store.getOperation("op-done").status, "done");
  } finally {
    temp.cleanup();
  }
});

test("agent tokens are stored as hashes, shown by their last characters, and stop working once revoked", () => {
  const temp = makeTempDir("tracker-tokens-");
  try {
    const { token, secret } = createAgentToken(temp.dir, "  Claude Code — portable ");
    assert.match(secret, /^dtk_[A-Za-z0-9_-]{32}$/);
    assert.deepEqual([token.name, token.hint, token.lastUsedAt], ["Claude Code — portable", secret.slice(-4), null]);
    assert.ok(!fs.readFileSync(path.join(temp.dir, "agent-tokens.json"), "utf-8").includes(secret), "the token is never stored in clear");
    assert.ok(!("hash" in listAgentTokens(temp.dir)[0]), "the GUI never receives the hash");

    assert.equal(authenticateAgent(temp.dir, `${secret}x`), null);
    assert.equal(authenticateAgent(temp.dir, secret)?.id, token.id);
    assert.ok(listAgentTokens(temp.dir)[0].lastUsedAt);

    revokeAgentToken(temp.dir, token.id);
    assert.equal(authenticateAgent(temp.dir, secret), null);
    assert.deepEqual(listAgentTokens(temp.dir), []);
    assert.throws(() => revokeAgentToken(temp.dir, token.id), /does not exist/);
  } finally {
    temp.cleanup();
  }
});

test("the server needs APP_PORT, an https APP_URL (http only on localhost) and a long AUTH_SECRET", () => {
  const secret = "x".repeat(32);
  assert.deepEqual(readServerConfig({ APP_PORT: "4700", APP_URL: "https://deps.example.com/", AUTH_SECRET: secret }), {
    port: 4700,
    listenHost: "127.0.0.1",
    appUrl: "https://deps.example.com",
    authSecret: secret,
    trustedProxies: [],
  });
  assert.equal(readServerConfig({ APP_PORT: "4700", APP_URL: "http://localhost:4700", AUTH_SECRET: secret }).listenHost, "127.0.0.1");
  assert.equal(readServerConfig({ APP_PORT: "4700", APP_URL: "https://a.b", AUTH_SECRET: secret, LISTEN_HOST: "0.0.0.0" }).listenHost, "0.0.0.0");
  assert.equal(readServerConfig({ APP_PORT: "4700", APP_URL: "https://a.b", AUTH_SECRET: secret, LISTEN_HOST: " 10.0.0.5 " }).listenHost, "10.0.0.5");
  assert.equal(readServerConfig({ APP_PORT: "4700", APP_URL: "http://localhost:4700", AUTH_SECRET: secret, LISTEN_HOST: "::1" }).listenHost, "::1");
  assert.throws(() => readServerConfig({ APP_PORT: "4700", APP_URL: "https://a.b", AUTH_SECRET: secret, LISTEN_HOST: "example.com" }), /LISTEN_HOST is not an IP address/);
  assert.throws(() => readServerConfig({ APP_PORT: "4700", APP_URL: "http://localhost:4700", AUTH_SECRET: secret, LISTEN_HOST: "0.0.0.0" }), /loopback address with an http APP_URL/);
  assert.deepEqual(readServerConfig({ APP_PORT: "1", APP_URL: "https://a.b", AUTH_SECRET: secret, TRUSTED_PROXIES: "127.0.0.1, 10.0.0.0/8,::1" }).trustedProxies, ["127.0.0.1", "10.0.0.0/8", "::1"]);
  assert.throws(() => readServerConfig({ APP_URL: "https://a.b", AUTH_SECRET: secret }), /APP_PORT is not set/);
  assert.throws(() => readServerConfig({ APP_PORT: "99999", APP_URL: "https://a.b", AUTH_SECRET: secret }), /APP_PORT is invalid/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", AUTH_SECRET: secret }), /APP_URL is not set/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", APP_URL: "http://deps.example.com", AUTH_SECRET: secret }), /only accepted on localhost/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", APP_URL: "https://a.b/tracker", AUTH_SECRET: secret }), /without path/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", APP_URL: "https://a.b" }), /AUTH_SECRET is not set/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", APP_URL: "https://a.b", AUTH_SECRET: "short" }), /too short/);
  assert.throws(() => readServerConfig({ APP_PORT: "1", APP_URL: "https://a.b", AUTH_SECRET: secret, TRUSTED_PROXIES: "10.0.0.0/40" }), /invalid entry/);
});

test("changes coming from another site are refused", () => {
  const app = "https://deps.example.com";
  assert.equal(crossSiteRejection("GET", { secFetchSite: "cross-site" }, app), null);
  assert.equal(crossSiteRejection("POST", { secFetchSite: "same-origin" }, app), null);
  assert.match(crossSiteRejection("POST", { secFetchSite: "same-site" }, app)!, /Sec-Fetch-Site/);
  assert.equal(crossSiteRejection("PUT", { origin: app }, app), null);
  assert.equal(crossSiteRejection("DELETE", {}, app), null);
  assert.match(crossSiteRejection("DELETE", { origin: "https://evil.example" }, app)!, /Origin/);
});

test("Store reads an operation saved before the package managers: npm projects, vulnerabilities and changes", () => {
  const temp = makeTempDir("tracker-managers-");
  try {
    const store = new Store(temp.dir);
    const saved: any = operation({ id: "op-old" });
    saved.projects = ["", "gui"];
    saved.remaining = [{ project: "gui", name: "lodash", severity: "high", fix: "available" }];
    saved.changes = [{ project: "", name: "lodash", from: "1.0.0", to: "1.0.1" }];
    fs.writeFileSync(path.join(temp.dir, "operations", "op-old.json"), JSON.stringify(saved));
    const read = store.getOperation("op-old");
    assert.deepEqual(read.projects, [{ path: "", manager: "npm" }, { path: "gui", manager: "npm" }]);
    assert.equal(read.remaining[0].manager, "npm");
    assert.equal(read.changes[0].manager, "npm");
  } finally {
    temp.cleanup();
  }
});

test("Store reads an operation saved without the vulnerabilities of its first audit", () => {
  const temp = makeTempDir("tracker-found-");
  try {
    const store = new Store(temp.dir);
    const remaining = [{ project: "", manager: "npm" as const, name: "lodash", severity: "high" as const, fix: "available" as const }];
    for (const [id, afterFix] of [["op-audit", null], ["op-fix", 1]] as const) {
      const saved = { ...operation({ id, remaining, counts: { initial: 1, afterFix, afterRepair: null } }) } as Partial<Operation>;
      delete saved.found;
      fs.writeFileSync(path.join(temp.dir, "operations", `${id}.json`), JSON.stringify(saved));
    }
    assert.deepEqual(store.getOperation("op-audit").found, remaining, "without a fix, the remaining ones are those of the audit");
    assert.deepEqual(store.getOperation("op-fix").found, [], "after a fix, they are unknown");
  } finally {
    temp.cleanup();
  }
});

test("Store reads an operation saved without scope as an audit of every dependency, and an alert without scope as of unknown scope", () => {
  const temp = makeTempDir("tracker-scope-");
  try {
    const store = new Store(temp.dir);
    const saved = operation() as Partial<Operation>;
    delete saved.scope;
    fs.writeFileSync(path.join(temp.dir, "operations", "op-1.json"), JSON.stringify(saved));
    assert.equal(store.getOperation("op-1").scope, "all");
    const stored = repo("octo/demo", [alert(1, "high", "lodash")]) as any;
    delete stored.alerts[0].scope;
    fs.writeFileSync(path.join(temp.dir, "repos.json"), JSON.stringify({ categories: [], repos: [stored] }));
    assert.equal(store.getRepo("octo/demo").alerts[0].scope, null);
  } finally {
    temp.cleanup();
  }
});

test("Store reads an operation saved before the repair step as one whose repair was skipped", () => {
  const temp = makeTempDir("tracker-repair-");
  try {
    const store = new Store(temp.dir);
    const saved = operation({ steps: { clone: "done", audit: "done", fix: "done", repair: "skipped", push: "skipped" } }) as any;
    delete saved.steps.repair;
    delete saved.counts.afterRepair;
    delete saved.repair;
    fs.writeFileSync(path.join(temp.dir, "operations", "op-1.json"), JSON.stringify(saved));
    const read = store.getOperation("op-1");
    assert.equal(read.steps.repair, "skipped");
    assert.equal(read.counts.afterRepair, null);
    assert.equal(read.repair, null);
  } finally {
    temp.cleanup();
  }
});

test("Store reads an operation that waited for a decision of the user as cancelled, its fixes by Claude without their sessions", () => {
  const temp = makeTempDir("tracker-waiting-");
  try {
    const store = new Store(temp.dir);
    const saved = operation({ status: "waiting_push" as any }) as any;
    saved.steps = { clone: "done", audit: "done", fix: "done", analysis: "done", force: "skipped", repair: "done", push: "pending" };
    saved.counts = { initial: 2, afterFix: 1, afterForce: null, afterRepair: 0 };
    saved.forceCandidates = [];
    saved.analysis = { startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, turns: 1, activity: [], report: null, task: null, error: null };
    saved.sessions = [{ kind: "analysis" }];
    saved.repair = { runs: 1, startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, turns: 3, activity: [], base: "b", auditCommit: null, commit: null, report: null, task: null, error: null };
    fs.writeFileSync(path.join(temp.dir, "operations", "op-1.json"), JSON.stringify(saved));
    const read = store.getOperation("op-1") as any;
    assert.equal(read.status, "cancelled");
    assert.deepEqual(Object.keys(read.steps), ["clone", "audit", "fix", "repair", "push"]);
    assert.deepEqual(read.counts, { initial: 2, afterFix: 1, afterRepair: 0 });
    assert.deepEqual([read.repair.turns, read.repair.events], [3, []]);
    assert.ok(!("analysis" in read) && !("sessions" in read) && !("forceCandidates" in read) && !("runs" in read.repair));
  } finally {
    temp.cleanup();
  }
});

test("organizerUrl requires an absolute https address, except for a site on this machine", () => {
  assert.equal(organizerUrl("https://organizer.example.com/"), "https://organizer.example.com");
  assert.equal(organizerUrl("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.throws(() => organizerUrl("http://organizer.example.com"), /must use https/);
  assert.throws(() => organizerUrl("organizer.example.com"), /not an absolute URL/);
  assert.throws(() => organizerUrl("https://user:pw@organizer.example.com"), /credentials/);
});

test("saveSettings tests a changed organizer connection, checks a new Claude token and never returns the tokens", async () => {
  const temp = makeTempDir("tracker-settings-");
  const checked: string[] = [];
  const checks: SettingsChecks = {
    organizer: async (connection) => {
      checked.push(`organizer ${connection.url} ${connection.token}`);
      return { space: { id: "s-1", name: "Maintenance" }, owner: { id: "u-1", name: "Matthieu Pin", email: "m@example.com" } };
    },
    claudeToken: async (token) => {
      checked.push(`claude ${token}`);
      if (token === "bad-token") throw new Error("The Claude token was refused: Invalid bearer token");
    },
    githubToken: async (token) => {
      checked.push(`github ${token}`);
      return { login: "octo", expiresAt: null };
    },
  };
  const analysis = { maxTurns: 40, maxMinutes: 15 };
  const key = parseVaultKey(generateVaultKey());
  try {
    assert.deepEqual(readSettings(temp.dir, key), DEFAULT_SETTINGS);

    const view = await saveSettings(temp.dir, key, { organizerUrl: "https://organizer.example.com", organizerToken: "org-secret-1234", claudeToken: "sk-ant-oat01-abcd", analysis }, checks);
    assert.deepEqual(checked, ["organizer https://organizer.example.com org-secret-1234", "claude sk-ant-oat01-abcd"]);
    assert.deepEqual(view.organizer, { url: "https://organizer.example.com", tokenHint: "1234", space: "Maintenance", owner: "Matthieu Pin" });
    assert.equal(view.claude.tokenHint, "abcd");
    assert.equal(Date.parse(view.claude.expiresAt!) - Date.parse(view.claude.savedAt!), 365 * 24 * 3600_000);
    assert.equal(view.ready, true);
    assert.ok(!JSON.stringify(view).includes("org-secret") && !JSON.stringify(view).includes("sk-ant"), "the GUI never receives a whole token");

    checked.length = 0;
    const limits = await saveSettings(temp.dir, key, { organizerUrl: "https://organizer.example.com", analysis: { ...analysis, maxTurns: 60 } }, checks);
    assert.deepEqual(checked, [], "an unchanged connection and no new Claude token need no check");
    assert.equal(limits.analysis.maxTurns, 60);

    await assert.rejects(saveSettings(temp.dir, key, { organizerUrl: "https://organizer.example.com", claudeToken: "bad-token", analysis }, checks), /Invalid bearer token/);
    assert.equal(readSettings(temp.dir, key).claude.token, "sk-ant-oat01-abcd", "a refused token saves nothing");
    assert.equal(readSettings(temp.dir, key).analysis.maxTurns, 60);

    const file = path.join(temp.dir, "settings.json");
    const written = fs.readFileSync(file, "utf-8");
    assert.ok(!written.includes("org-secret-1234") && !written.includes("sk-ant-oat01-abcd"), "the tokens are encrypted in settings.json");
    assert.throws(() => readSettings(temp.dir, parseVaultKey(generateVaultKey())), /cannot be read: VAULT_KEY does not decrypt/);

    const legacy = JSON.parse(written);
    legacy.organizer.token = "org-legacy-5678";
    fs.writeFileSync(file, JSON.stringify(legacy));
    assert.throws(() => readSettings(temp.dir, key), /cannot be read/, "a token in clear is never read as such");
    assert.equal(encryptStoredTokens(temp.dir, key), true);
    assert.equal(encryptStoredTokens(temp.dir, key), false, "the file is rewritten once");
    assert.ok(!fs.readFileSync(file, "utf-8").includes("org-legacy-5678"));
    assert.deepEqual([readSettings(temp.dir, key).organizer.token, readSettings(temp.dir, key).claude.token], ["org-legacy-5678", "sk-ant-oat01-abcd"]);
  } finally {
    temp.cleanup();
  }
});

test("saveSettings checks the GitHub tokens with their account and expiry, keeps them encrypted, and removes the deployment token on null", async () => {
  const temp = makeTempDir("tracker-deploy-token-");
  const checked: string[] = [];
  const checks: SettingsChecks = {
    organizer: async () => {
      throw new Error("no organizer here");
    },
    claudeToken: async () => {},
    githubToken: async (token) => {
      checked.push(token);
      if (token.startsWith("bad")) throw new Error("GitHub rejected the token (401: Bad credentials).");
      return { login: "Matthieu-Pesnot-Pin", expiresAt: "2026-12-14T14:31:47.000Z" };
    },
  };
  const analysis = { maxTurns: 40, maxMinutes: 15 };
  const key = parseVaultKey(generateVaultKey());
  try {
    assert.deepEqual(readSettings(temp.dir, key).deploy, { token: null, savedAt: null, login: null, expiresAt: null }, "a settings file without the deployment token reads it as absent");
    const saved = await saveSettings(temp.dir, key, { organizerUrl: "", githubToken: "github_pat_tracker_1234", deployToken: "github_pat_read_only_9876", analysis }, checks);
    assert.deepEqual(checked, ["github_pat_tracker_1234", "github_pat_read_only_9876"]);
    assert.deepEqual([saved.github.tokenHint, saved.github.login, saved.github.expiresAt], ["1234", "Matthieu-Pesnot-Pin", "2026-12-14T14:31:47.000Z"]);
    assert.equal(saved.deploy.tokenHint, "9876");
    assert.ok(saved.deploy.savedAt);
    assert.equal(readSettings(temp.dir, key).github.token, "github_pat_tracker_1234");
    await assert.rejects(saveSettings(temp.dir, key, { organizerUrl: "", githubToken: "bad-tracker", analysis }, checks), /rejected the token/);
    assert.equal(readSettings(temp.dir, key).github.token, "github_pat_tracker_1234", "a refused tracker token saves nothing");
    assert.ok(!JSON.stringify(saved).includes("github_pat"), "the GUI never receives the whole token");
    assert.ok(!fs.readFileSync(path.join(temp.dir, "settings.json"), "utf-8").includes("github_pat"), "the token is encrypted in settings.json");
    assert.equal(readSettings(temp.dir, key).deploy.token, "github_pat_read_only_9876");

    await assert.rejects(saveSettings(temp.dir, key, { organizerUrl: "", deployToken: "bad-deploy", analysis }, checks), /rejected the token/);
    assert.equal(readSettings(temp.dir, key).deploy.token, "github_pat_read_only_9876", "a refused token saves nothing");
    assert.equal((await saveSettings(temp.dir, key, { organizerUrl: "", analysis }, checks)).deploy.tokenHint, "9876", "an absent token keeps the saved one");

    const removed = await saveSettings(temp.dir, key, { organizerUrl: "", deployToken: null, analysis }, checks);
    assert.deepEqual(removed.deploy, { tokenHint: null, savedAt: null, login: null, expiresAt: null });
    assert.equal(readSettings(temp.dir, key).deploy.token, null);
    assert.equal(readSettings(temp.dir, key).github.token, "github_pat_tracker_1234", "removing the deployment token keeps the tracker token");
  } finally {
    temp.cleanup();
  }
});

test("GITHUB_TOKEN is taken over into the settings once, checked and encrypted, then ignored", async () => {
  const temp = makeTempDir("tracker-env-token-");
  const key = parseVaultKey(generateVaultKey());
  let accept = false;
  const checks: SettingsChecks = {
    organizer: async () => {
      throw new Error("no organizer here");
    },
    claudeToken: async () => {},
    githubToken: async () => {
      if (!accept) throw new Error("GitHub rejected the token (401: Bad credentials).");
      return { login: "octo", expiresAt: null };
    },
  };
  try {
    assert.deepEqual(await adoptEnvGitHubToken(temp.dir, key, undefined, checks), { status: "none" });
    assert.deepEqual(await adoptEnvGitHubToken(temp.dir, key, "  ", checks), { status: "none" });
    const refused = await adoptEnvGitHubToken(temp.dir, key, "ghp_from_env_0000", checks);
    assert.equal(refused.status, "adopted");
    assert.match((refused as any).warning, /rejected the token/, "a token GitHub refuses is taken over anyway, with a warning");
    const stored = readSettings(temp.dir, key).github;
    assert.deepEqual([stored.token, stored.login], ["ghp_from_env_0000", null]);
    assert.ok(!fs.readFileSync(path.join(temp.dir, "settings.json"), "utf-8").includes("ghp_from_env"), "the token is encrypted");
    accept = true;
    assert.deepEqual(await adoptEnvGitHubToken(temp.dir, key, "ghp_other_1111", checks), { status: "ignored" });
    assert.equal(readSettings(temp.dir, key).github.token, "ghp_from_env_0000", "the token of the settings wins");
  } finally {
    temp.cleanup();
  }
});

test("Store keeps the 20 most recent operations of a repository", () => {
  const temp = makeTempDir("tracker-prune-");
  try {
    const store = new Store(temp.dir);
    store.addRepo(repo("octo/demo"));
    for (let index = 0; index < 23; index += 1) {
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
      store.createOperation(operation({ id: `op-${String(index).padStart(2, "0")}`, status: "done", createdAt }));
    }
    const operations = store.listOperations("octo/demo");
    assert.equal(operations.length, 20);
    assert.equal(operations[0].id, "op-22");
    assert.equal(operations[19].id, "op-03");
  } finally {
    temp.cleanup();
  }
});

test("staleRepos selects repositories never synced or synced too long ago, deprecated ones aside", () => {
  const temp = makeTempDir("tracker-stale-");
  try {
    const store = new Store(temp.dir);
    const at = Date.parse("2026-01-01T01:00:00.000Z");
    store.addRepo(repo("o/never"));
    store.addRepo(repo("o/old", [], "2026-01-01T00:40:00.000Z"));
    store.addRepo(repo("o/fresh", [], "2026-01-01T00:55:00.000Z"));
    store.addRepo({ ...repo("o/deprecated", [], "2026-01-01T00:10:00.000Z"), deprecatedAt: "2026-01-01T00:20:00.000Z" });
    assert.deepEqual(staleRepos(store, 10 * 60_000, at).map((r) => r.id), ["o/never", "o/old"]);
  } finally {
    temp.cleanup();
  }
});

test("the audit targets every repository, a category or the queue in its order, deprecated ones aside", () => {
  const temp = makeTempDir("tracker-target-");
  try {
    const store = new Store(temp.dir);
    const category = store.createCategory("MCP");
    store.addRepo({ ...repo("o/a"), categoryId: category.id, queuedAt: "2026-01-02T00:00:00.000Z" });
    store.addRepo({ ...repo("o/b"), categoryId: category.id });
    store.addRepo({ ...repo("o/c"), queuedAt: "2026-01-01T00:00:00.000Z" });
    store.addRepo({ ...repo("o/d"), categoryId: category.id, queuedAt: "2026-01-01T12:00:00.000Z", deprecatedAt: "2026-01-03T00:00:00.000Z" });
    const ids = (repos: Repo[]) => repos.map((r) => r.id).sort();
    assert.deepEqual(ids(auditTargetRepos(store, { kind: "all" })), ["o/a", "o/b", "o/c"]);
    assert.deepEqual(ids(auditTargetRepos(store, { kind: "category", categoryId: category.id })), ["o/a", "o/b"]);
    assert.deepEqual(auditTargetRepos(store, { kind: "queue" }).map((r) => r.id), ["o/c", "o/a"]);
    assert.deepEqual(queuedRepos(store).map((r) => r.id), ["o/c", "o/a"]);
    assert.throws(() => auditTargetRepos(store, { kind: "category", categoryId: "missing" }), /does not exist/);
  } finally {
    temp.cleanup();
  }
});

test("describeOperation reports counts, changes and the pull request", () => {
  const text = describeOperation(
    operation({
      status: "done",
      projects: [{ path: "", manager: "npm" }, { path: "gui", manager: "npm" }],
      steps: { clone: "done", audit: "done", fix: "done", repair: "skipped", push: "done" },
      counts: { initial: 4, afterFix: 2, afterRepair: null },
      changes: [{ project: "gui", manager: "npm", name: "lodash", from: "4.17.20", to: "4.18.1" }],
      branch: "fix/npm-audit-2026-10-28-143205",
      pullRequest: { number: 7, url: "https://github.com/octo/demo/pull/7" },
    })
  );
  assert.match(text, /^Fix of octo\/demo \(branch main\), production dependencies \(operation op-1\): done\./);
  assert.match(text, /Projects: \.\/ \(npm\), gui\/ \(npm\)/);
  assert.match(text, /Vulnerabilities: 4 found, 2 left after the automatic fixes/);
  assert.match(text, /Updated packages \(1\): gui\/lodash 4\.17\.20 → 4\.18\.1/);
  assert.match(text, /Pull request #7: https:\/\/github.com\/octo\/demo\/pull\/7 \(branch fix\/npm-audit-2026-10-28-143205\)/);

  const running = describeOperation(
    operation({
      steps: { clone: "done", audit: "done", fix: "done", repair: "running", push: "pending" },
      repair: { startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, turns: 3, activity: ["Read package.json"], events: [], base: "abc", auditCommit: null, commit: null, report: null, task: null, error: null },
    })
  );
  assert.match(running, /: running\.\n- In progress: fixes by Claude\n- Claude: 3 turn\(s\); last actions: Read package\.json/);
});

test("setup-mcp declares the MCP mode with the server address and an agent token", () => {
  const temp = makeTempDir("tracker-setup-");
  try {
    assert.deepEqual(parseConnection(["--server_url=http://localhost:4700/", "--token=dtk_abc"]), { connection: { serverUrl: "http://localhost:4700", token: "dtk_abc" } });
    assert.match((parseConnection(["--token=dtk_abc"]) as { error: string }).error, /--server_url est obligatoire/);
    assert.match((parseConnection(["--server_url=http://localhost:4700"]) as { error: string }).error, /--token est obligatoire/);
    assert.match((parseConnection(["--server_url=ftp://x", "--token=t"]) as { error: string }).error, /protocole "ftp:"/);
    assert.equal(
      setupCommand({ serverUrl: "http://localhost:4700", token: "dtk_abc" }),
      "npx -y @imenam/mcp-dependabot-tracker --claude-setup-mcp --server_url=http://localhost:4700 --token=dtk_abc"
    );

    const connection = { serverUrl: "http://localhost:4700", token: "dtk_abc" };
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(runSetupMcp({ cwd: temp.dir, force: false, connection }), 0);
    } finally {
      console.log = log;
    }
    const config = JSON.parse(fs.readFileSync(path.join(temp.dir, ".mcp.json"), "utf-8"));
    assert.deepEqual(config.mcpServers["mcp-dependabot-tracker"], {
      command: "npx",
      args: ["-y", "@imenam/mcp-dependabot-tracker", "mcp"],
      env: { SERVER_URL: "http://localhost:4700", AGENT_TOKEN: "dtk_abc" },
    });

    const error = console.error;
    console.error = () => {};
    try {
      assert.equal(runSetupMcp({ cwd: temp.dir, force: false, connection }), 1);
    } finally {
      console.error = error;
    }
  } finally {
    temp.cleanup();
  }
});

test("the fixes by Claude check that bubblewrap can build a sandbox on Linux, and only there", async () => {
  await assertSandboxAvailable("win32", "no-such-bwrap");
  await assert.rejects(assertSandboxAvailable("linux", "no-such-bwrap"), /The fixes by Claude need bubblewrap \(bwrap\).*not in the PATH of the server\. Install it on the server: sudo apt-get install -y bubblewrap socat/);
  await assert.rejects(assertSandboxAvailable("linux", process.execPath), /bubblewrap \(bwrap\) is installed but cannot create a sandbox for the account of the server: .*--ro-bind[\s\S]*apparmor_restrict_unprivileged_userns/);
});

test("operationSummary sums an operation up for the history of its repository", () => {
  const fix = operationSummary(
    operation({
      status: "done",
      counts: { initial: 4, afterFix: 2, afterRepair: 0 },
      repair: { startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, turns: 1, activity: [], events: [], base: "b", auditCommit: null, commit: null, report: null, task: null, error: null },
    })
  );
  assert.deepEqual([fix.before, fix.after, fix.claude], [4, 0, true]);
  const audit = operationSummary(operation({ kind: "audit", status: "done", counts: { initial: 6, afterFix: null, afterRepair: null } }));
  assert.deepEqual([audit.before, audit.after, audit.claude], [6, 6, false]);
  assert.ok(!("log" in fix) && !("repair" in fix), "the history leaves the log and the session of Claude out");
});

/** Arguments du gestionnaire pour l'appel de l'outil `name` de Claude. */
function toolArgs(name: string, args: Record<string, unknown>, scope: "production" | "all"): string[] {
  const found = toolsOf(["npm", "pnpm", "composer"]).find(({ tool }) => tool.name === name);
  if (!found) throw new Error(`Unknown tool: ${name}`);
  return found.tool.args(args, scope);
}

test("the packages server of Claude gets the system variables of the server, where Podman finds its images, and none of its secrets", () => {
  const saved = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, VAULT_KEY: process.env.VAULT_KEY };
  process.env.HOME = "/var/lib/dependabot-tracker";
  process.env.XDG_RUNTIME_DIR = "/run/user/984";
  process.env.VAULT_KEY = "secret";
  try {
    const server = packagesServer({ cwd: "/clone/repo", scope: "production", managers: ["npm"], containers: { command: ["podman"] } }, "/clone/cache");
    assert.equal(server.env.HOME, "/var/lib/dependabot-tracker");
    assert.equal(server.env.XDG_RUNTIME_DIR, "/run/user/984");
    assert.equal(server.env.VAULT_KEY, undefined);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("the npm tools of Claude run fixed npm commands, with names only as arguments", () => {
  assert.deepEqual(toolArgs("npm_install_lockfile", { project: "", packages: ["mermaid@12.0.1"] }, "production"), ["install", "--package-lock-only", "--ignore-scripts", "mermaid@12.0.1"]);
  assert.deepEqual(toolArgs("npm_audit", { project: "web" }, "production"), ["audit", "--omit=dev"]);
  assert.deepEqual(toolArgs("npm_audit", { project: "web" }, "all"), ["audit"]);
  assert.deepEqual(toolArgs("npm_run", { project: "", script: "test:unit" }, "all"), ["run", "test:unit"]);
  assert.deepEqual(toolArgs("tsc", { project: "" }, "all"), ["exec", "--no", "--", "tsc", "--noEmit"]);
  assert.throws(() => toolArgs("npm_install_lockfile", { project: "", packages: ["--global"] }, "all"), /package or script name/);
  assert.throws(() => toolArgs("npm_run", { project: "", script: "test; rm -rf /" }, "all"), /package or script name/);
  assert.throws(() => toolArgs("npm_ci", { project: "", force: true }, "all"), /force/);
  assert.deepEqual(
    toolsOf(["npm"]).map(({ tool }) => tool.name),
    ["npm_install_lockfile", "npm_audit", "npm_ci", "npm_test", "npm_run", "npm_ls", "tsc"]
  );
  assert.deepEqual(npm.command({ runtime: { command: ["podman"] }, workspace: { root: process.cwd(), cache: "c" }, scope: "all", log: () => {} }, "", ["ci"]).command, ["npm", "ci"]);
});

test("the pnpm tools of Claude run fixed pnpm commands, and only the tools of the managers of the repository are served", () => {
  assert.deepEqual(toolArgs("pnpm_install_lockfile", { project: "" }, "all"), ["install", "--lockfile-only", "--ignore-scripts"]);
  assert.deepEqual(toolArgs("pnpm_audit", { project: "" }, "production"), ["audit", "--prod"]);
  assert.deepEqual(toolArgs("pnpm_run", { project: "", script: "build", filter: "web" }, "all"), ["--filter", "web", "run", "build"]);
  assert.deepEqual(toolArgs("pnpm_why", { project: "", package: "lodash" }, "all"), ["why", "-r", "lodash"]);
  assert.throws(() => toolArgs("pnpm_run", { project: "", script: "build", filter: "--global" }, "all"), /package or script name/);
  assert.ok(toolsOf(["pnpm"]).every(({ tool }) => tool.name.startsWith("pnpm_")));
  assert.ok(!toolsOf(["npm"]).some(({ tool }) => tool.name.startsWith("pnpm_")));
});

test("the package manager commands only run in a project folder of the clone", () => {
  const temp = makeTempDir("containers-");
  try {
    const root = path.join(temp.dir, "repo");
    fs.mkdirSync(path.join(root, "web", "node_modules", "x"), { recursive: true });
    fs.mkdirSync(path.join(root, "vendor", "y"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.writeFileSync(path.join(root, "web", "package.json"), "{}");
    fs.writeFileSync(path.join(root, "web", "node_modules", "x", "package.json"), "{}");
    fs.writeFileSync(path.join(root, "vendor", "y", "composer.json"), "{}");
    const workspace = { root, cache: path.join(temp.dir, "cache") };
    assert.equal(projectDir(workspace, "", "package.json"), root);
    assert.equal(projectDir(workspace, "web", "package.json"), path.join(root, "web"));
    assert.throws(() => projectDir(workspace, "..", "package.json"), /not a project folder/);
    assert.throws(() => projectDir(workspace, "web/node_modules/x", "package.json"), /not a project folder/);
    assert.throws(() => projectDir(workspace, "vendor/y", "composer.json"), /not a project folder/);
    assert.throws(() => projectDir(workspace, "src", "package.json"), /has no package.json/);
  } finally {
    temp.cleanup();
  }
});

test("a container mounts the clone and the cache only, without capabilities, privileges or secrets", () => {
  const workspace = { root: "/srv/op/repo", cache: "/srv/op/cache" };
  const args = runArgs(workspace, "c-1", { image: "docker.io/library/node:26-slim", cwd: "web", command: ["npm", "ci"], env: { npm_config_cache: "/cache/npm" } });
  const values = (flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
  assert.equal(args[0], "run");
  assert.deepEqual(values("--volume"), ["/srv/op/repo:/work", "/srv/op/cache:/cache"], "only the clone and the cache of the operation are mounted");
  for (const flag of ["--rm", "--init", "--pull=never", "--userns=keep-id", "--cap-drop=all", "--security-opt=no-new-privileges", "--read-only"]) assert.ok(args.includes(flag), flag);
  assert.deepEqual(values("--workdir"), ["/work/web"]);
  assert.deepEqual(values("--name"), ["c-1"]);
  assert.ok(values("--env").includes("npm_config_cache=/cache/npm"));
  assert.ok(values("--env").includes("HOME=/tmp"));
  assert.ok(!values("--env").some((entry) => /^(GITHUB_TOKEN|VAULT_KEY|AUTH_SECRET|PATH)=/.test(entry)), "no variable of the server reaches the container");
  assert.deepEqual(args.slice(-3), ["docker.io/library/node:26-slim", "npm", "ci"]);
});

test("Podman must be installed and rootless", async () => {
  const temp = makeTempDir("podman-check-");
  try {
    await assert.rejects(assertContainersAvailable({ command: ["no-such-podman"] }, temp.dir), /Podman cannot be started.*sudo apt-get install -y podman uidmap passt/s);
    const rootful = path.join(temp.dir, "rootful.js");
    fs.writeFileSync(rootful, "process.stdout.write('false\\n');");
    await assert.rejects(assertContainersAvailable({ command: [process.execPath, rootful] }, temp.dir), /Podman runs rootful/);
    const rootless = path.join(temp.dir, "rootless.js");
    fs.writeFileSync(rootless, "process.stdout.write('true\\n');");
    await assertContainersAvailable({ command: [process.execPath, rootless] }, temp.dir);
  } finally {
    temp.cleanup();
  }
});

test("the id of a missing image is null, and a refused removal gives Podman's reason", async () => {
  const temp = makeTempDir("podman-images-");
  try {
    const script = path.join(temp.dir, "podman.js");
    fs.writeFileSync(
      script,
      [
        "const [sub, ...args] = process.argv.slice(2);",
        "if (sub === 'image') { if (args.at(-1) === 'known') { console.log('sha-1'); } else { console.error('image not known'); process.exit(125); } }",
        "if (sub === 'rmi') { if (args[0] === 'busy') { console.error('Error: image used by 1 container'); process.exit(2); } }",
      ].join("\n")
    );
    const runtime = { command: [process.execPath, script] };
    assert.equal(await imageId(runtime, "known", temp.dir), "sha-1");
    assert.equal(await imageId(runtime, "missing", temp.dir), null);
    assert.equal(await removeImage(runtime, "old", temp.dir), null);
    assert.match((await removeImage(runtime, "busy", temp.dir)) ?? "", /image used by 1 container/);
  } finally {
    temp.cleanup();
  }
});

test("a cancelled container command removes its container", async () => {
  const temp = makeTempDir("podman-cancel-");
  try {
    const script = path.join(temp.dir, "podman.js");
    const log = path.join(temp.dir, "calls.txt");
    fs.writeFileSync(script, `require("fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).slice(0, 2).join(" ") + "\\n"); if (process.argv[2] === "run") setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const running = runInContainer({ command: [process.execPath, script] }, { root: temp.dir, cache: path.join(temp.dir, "cache") }, { image: "img", cwd: "", command: ["sleep"] }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();
    await assert.rejects(running, /Cancelled/);
    const calls = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
    assert.equal(calls[0], "run --rm");
    assert.equal(calls[1], "rm --force", "the container is removed, it would outlive the podman client");
  } finally {
    temp.cleanup();
  }
});

test("the vault encrypts with VAULT_KEY and refuses another key or an invalid one", () => {
  const key = parseVaultKey(generateVaultKey());
  const sealed = encryptSecret("secret", key);
  assert.match(sealed, /^v1:/);
  assert.equal(decryptSecret(sealed, key), "secret");
  assert.throws(() => decryptSecret(sealed, parseVaultKey(generateVaultKey())), /does not decrypt/);
  assert.throws(() => parseVaultKey(undefined), /VAULT_KEY is not set/);
  assert.throws(() => parseVaultKey("abc"), /not a valid key/);
});

test("the key line and the installation command target the dedicated file, and keep SSH Gate's file readable by sshd", () => {
  assert.equal(keyLine("ssh-ed25519 AAAA c"), "restrict,pty ssh-ed25519 AAAA c");
  assert.equal(keyLine("ssh-ed25519 AAAA c", "10.0.0.1"), 'restrict,pty,from="10.0.0.1" ssh-ed25519 AAAA c');
  const command = installCommand("ssh-ed25519 AAAA c");
  assert.ok(command.includes("AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys.d/ssh-gate .ssh/authorized_keys.d/dependabot-tracker"));
  assert.ok(!command.includes("\n"));
  assert.deepEqual(validateServerInput({ name: " web ", host: "10.0.0.1", port: 2222, username: "deploy" }), { name: "web", host: "10.0.0.1", port: 2222, username: "deploy" });
  assert.throws(() => validateServerInput({ name: "web", host: "10.0.0.1", port: 70000, username: "deploy" }), /port/);
  assert.throws(() => validateServerInput({ name: "web", host: "10.0.0.1", port: 22, username: "a b" }), /Utilisateur invalide/);
});

test("the GitHub servers come from the environment and the tracker token from the settings", () => {
  assert.deepEqual(readGitHubServers({}), { apiUrl: "https://api.github.com", serverUrl: "https://github.com" });
  assert.deepEqual(readGitHubServers({ GITHUB_API_URL: "https://ghe.example.com/api/v3/", GITHUB_SERVER_URL: "https://ghe.example.com/" }), { apiUrl: "https://ghe.example.com/api/v3", serverUrl: "https://ghe.example.com" });
  assert.throws(() => gitHubConfig(readGitHubServers({}), null), /not set: enter it in the settings \(Réglages › GitHub\)/);
  assert.equal(gitHubConfig(readGitHubServers({}), "t").token, "t");
  assert.equal(tokenExpiration("2026-12-14 14:31:47 UTC"), "2026-12-14T14:31:47.000Z");
  assert.equal(tokenExpiration(null), null);
  assert.equal(tokenExpiration("not a date"), null);
});

test("the deployment token becomes the git variables of the script, and nothing without token", () => {
  assert.deepEqual(deployGitVariables("https://github.com", null), {});
  const variables = deployGitVariables("https://github.com", "github_pat_x");
  assert.deepEqual(variables, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-access-token:github_pat_x").toString("base64")}`,
  });
  const wrapper = remoteWrapper("git pull", variables);
  assert.ok(wrapper.indexOf("export GIT_CONFIG_VALUE_0=") < wrapper.indexOf("set -x"), "the variables are exported before the trace starts, so the token never appears in it");
});

test("the trace reader follows the lines of the script only, and reads the process id first", () => {
  const lines: number[] = [];
  const reader = new TraceReader((line) => lines.push(line));
  reader.push("__DTPID_4242__\n+__DTrun.sh:6__ . /tmp/x/deploy.sh\n+__DTdeploy.sh:2__ echo a\n++__DTdep");
  reader.push("loy.sh:3__ date\nplain text\n");
  assert.equal(reader.pid, 4242);
  assert.deepEqual(lines, [2, 3]);
});

test("the remote wrapper exports the variables quoted and keeps the script intact", () => {
  const wrapper = remoteWrapper("echo $BRANCH", { BRANCH: "it's", REPO: "o/n" });
  assert.ok(wrapper.includes("export BRANCH='it'\\''s'"), wrapper);
  assert.ok(wrapper.includes("echo $BRANCH\nDTSCRIPT_"));
  assert.ok(wrapper.includes('bash "$d/run.sh" "$d/deploy.sh" </dev/null'));
});

test("the output keeps only its end beyond the limit", () => {
  assert.deepEqual(appendOutput("ab", "c"), { output: "abc", truncated: false });
  const long = appendOutput("x".repeat(OUTPUT_LIMIT), "yz");
  assert.equal(long.output.length, OUTPUT_LIMIT);
  assert.ok(long.output.endsWith("yz"));
  assert.equal(long.truncated, true);
});
