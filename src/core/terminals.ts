import crypto from "crypto";
import { StringDecoder } from "string_decoder";
import type { Client, ClientChannel } from "ssh2";
import type { TerminalBlocker, TerminalServerMessage, TerminalView } from "../../shared/schemas/terminal.schema.js";
import type { DeployServerStore } from "./deploy-servers.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { connectSsh, openShell } from "./ssh.js";
import type { Store } from "./store.js";

/** Durée sans activité après laquelle une session est fermée. */
export const IDLE_MINUTES = 10;

const IDLE_CHECK_MS = 30_000;

/** Fin de la sortie gardée, renvoyée à chaque page qui s'abonne. */
const SCROLLBACK_CHARS = 200_000;

const MAX_TERMINALS = 20;

const TICKET_TTL_MS = 30_000;

/** Compte de l'interface qui utilise un terminal. */
export interface TerminalAccount {
  id: string;
  email: string;
  twoFactor: boolean;
}

type Listener = (message: TerminalServerMessage) => void;

interface Terminal {
  view: TerminalView;
  accountId: string;
  email: string;
  repoId: string;
  serverId: string;
  client: Client;
  channel: ClientChannel;
  scrollback: string;
  listeners: Set<Listener>;
  /** Pages dont la liaison est saturée : la lecture du shell attend qu'il n'y en ait plus. */
  held: Set<Listener>;
  activeAt: number;
}

/** Abonnement d'une page à une session. */
export interface TerminalAttachment {
  /** Suspend (`true`) ou reprend la lecture du shell, quand la page ne suit plus. */
  hold(held: boolean): void;
  detach(): void;
}

/**
 * Terminaux interactifs : au plus une session par compte et par dépôt, un shell
 * avec pseudo-terminal sur une connexion SSH qui lui est propre. La session
 * survit à la fermeture de la page ; elle se termine sur demande, à la fin du
 * shell, après IDLE_MINUTES sans activité, ou quand le dépôt perd ce serveur.
 * Seuls les comptes à double authentification en ouvrent. Le journal garde les
 * ouvertures et les fermetures, jamais le contenu.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();

  /** Ouvertures en cours, par compte et dépôt. */
  private readonly opening = new Map<string, Promise<TerminalView>>();

  private readonly tickets = new Map<string, { terminalId: string; accountId: string; expiresAt: number }>();

  constructor(
    private readonly store: Store,
    private readonly servers: DeployServerStore,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now
  ) {
    setInterval(() => this.closeIdle(), IDLE_CHECK_MS).unref();
  }

  blocker(account: TerminalAccount, repoId: string): TerminalBlocker | null {
    if (!account.twoFactor) return "two_factor";
    const { deployServerId } = this.store.getRepo(repoId);
    if (deployServerId === null) return "no_server";
    const server = this.servers.get(deployServerId);
    if (server.publicKey === null) return "key_revoked";
    if (server.testedAt === null) return "untested";
    return null;
  }

  /** Session du compte sur le dépôt, null sans session. */
  find(account: TerminalAccount, repoId: string): TerminalView | null {
    return this.lookup(account, this.store.getRepo(repoId).id)?.view ?? null;
  }

  /** Ouvre la session du compte sur le dépôt, ou rend celle qui est déjà ouverte. */
  async open(account: TerminalAccount, repoId: string, size: { cols: number; rows: number }): Promise<TerminalView> {
    const repo = this.store.getRepo(repoId);
    this.assertAllowed(account, repo.id);
    const existing = this.lookup(account, repo.id);
    if (existing) return existing.view;

    const key = `${account.id} ${repo.id}`;
    let opening = this.opening.get(key);
    if (!opening) {
      if (this.terminals.size + this.opening.size >= MAX_TERMINALS) throw new ConflictError(`Pas plus de ${MAX_TERMINALS} terminaux ouverts à la fois.`);
      opening = this.connect(account, repo.id, repo.deployServerId!, size).finally(() => this.opening.delete(key));
      this.opening.set(key, opening);
    }
    return opening;
  }

  private assertAllowed(account: TerminalAccount, repoId: string): void {
    const blocker = this.blocker(account, repoId);
    if (blocker === "two_factor") throw new ConflictError("Le terminal est réservé aux comptes à double authentification.");
    if (blocker === "no_server") throw new ConflictError("Ce dépôt n'a pas de serveur de déploiement : choisissez-en un d'abord.");
    if (blocker === "key_revoked") throw new ConflictError("La clé de ce serveur a été révoquée : installez une nouvelle clé d'abord.");
    if (blocker === "untested") throw new ConflictError("Testez la connexion à ce serveur avant d'ouvrir un terminal.");
  }

  private async connect(account: TerminalAccount, repoId: string, serverId: string, size: { cols: number; rows: number }): Promise<TerminalView> {
    const server = this.servers.get(serverId);
    const { client } = await connectSsh(this.servers.target(serverId));
    let channel: ClientChannel;
    try {
      channel = await openShell(client, size);
      this.assertAllowed(account, repoId);
      const current = this.servers.get(serverId);
      if (this.store.getRepo(repoId).deployServerId !== serverId || current.publicKey !== server.publicKey || current.host !== server.host || current.port !== server.port) {
        throw new ConflictError("Le serveur ou sa clé a changé pendant l'ouverture du terminal : recommencez.");
      }
    } catch (err) {
      client.end();
      throw err;
    }

    const terminal: Terminal = {
      view: {
        id: `term-${crypto.randomBytes(8).toString("hex")}`,
        serverName: server.name,
        address: `${server.username}@${server.host}:${server.port}`,
        username: server.username,
        openedAt: new Date(this.now()).toISOString(),
      },
      accountId: account.id,
      email: account.email,
      repoId,
      serverId,
      client,
      channel,
      scrollback: "",
      listeners: new Set(),
      held: new Set(),
      activeAt: this.now(),
    };
    this.terminals.set(terminal.view.id, terminal);
    this.log(`Terminal ${terminal.view.id} opened by ${account.email} on ${terminal.view.address} for ${repoId}`);

    const stdout = new StringDecoder("utf8");
    const stderr = new StringDecoder("utf8");
    channel.on("data", (chunk: Buffer) => this.output(terminal, stdout.write(chunk)));
    channel.stderr.on("data", (chunk: Buffer) => this.output(terminal, stderr.write(chunk)));
    channel.on("close", () => this.end(terminal, "Le shell s'est terminé."));
    client.on("error", (err) => this.end(terminal, `Connexion SSH perdue : ${err.message}`));
    client.on("close", () => this.end(terminal, "Connexion SSH fermée par le serveur."));
    return terminal.view;
  }

  /** Ticket valable 30 secondes, une fois, pour la session du compte sur le dépôt. */
  issueTicket(account: TerminalAccount, repoId: string): { terminalId: string; ticket: string } {
    const terminal = this.lookup(account, this.store.getRepo(repoId).id);
    if (!terminal) throw new NotFoundError("Cette session de terminal est fermée.");
    const now = this.now();
    for (const [ticket, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(ticket);
    const ticket = crypto.randomBytes(24).toString("hex");
    this.tickets.set(ticket, { terminalId: terminal.view.id, accountId: account.id, expiresAt: now + TICKET_TTL_MS });
    return { terminalId: terminal.view.id, ticket };
  }

  /** Consomme le ticket ; vrai s'il était valable pour ce terminal et ce compte. */
  redeemTicket(ticket: string, terminalId: string, account: TerminalAccount): boolean {
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return entry !== undefined && entry.terminalId === terminalId && entry.accountId === account.id && entry.expiresAt > this.now();
  }

  /** Abonne une page : elle reçoit d'abord la sortie gardée, puis le direct. */
  attach(id: string, listener: Listener): TerminalAttachment {
    const terminal = this.get(id);
    terminal.activeAt = this.now();
    listener({ type: "replay", data: terminal.scrollback });
    terminal.listeners.add(listener);
    const hold = (held: boolean) => {
      if (held) terminal.held.add(listener);
      else terminal.held.delete(listener);
      if (terminal.held.size > 0) terminal.channel.pause();
      else terminal.channel.resume();
    };
    return {
      hold,
      detach: () => {
        terminal.listeners.delete(listener);
        hold(false);
      },
    };
  }

  write(id: string, data: string): void {
    const terminal = this.get(id);
    terminal.activeAt = this.now();
    terminal.channel.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.get(id).channel.setWindow(rows, cols, 0, 0);
  }

  /** Ferme la session du compte sur le dépôt, s'il y en a une. */
  close(account: TerminalAccount, repoId: string): void {
    const terminal = this.lookup(account, this.store.getRepo(repoId).id);
    if (terminal) this.end(terminal, "Session fermée.");
  }

  closeById(id: string, reason: string): void {
    const terminal = this.terminals.get(id);
    if (terminal) this.end(terminal, reason);
  }

  closeForServer(serverId: string, reason: string): void {
    for (const terminal of [...this.terminals.values()]) if (terminal.serverId === serverId) this.end(terminal, reason);
  }

  closeForRepo(repoId: string, reason: string): void {
    for (const terminal of [...this.terminals.values()]) if (terminal.repoId === repoId) this.end(terminal, reason);
  }

  /** Ferme les sessions sans frappe ni sortie depuis IDLE_MINUTES. */
  closeIdle(): void {
    const limit = this.now() - IDLE_MINUTES * 60_000;
    for (const terminal of [...this.terminals.values()]) {
      if (terminal.activeAt <= limit) this.end(terminal, `Session fermée après ${IDLE_MINUTES} min sans activité.`);
    }
  }

  private lookup(account: TerminalAccount, repoId: string): Terminal | null {
    return [...this.terminals.values()].find((terminal) => terminal.accountId === account.id && terminal.repoId === repoId) ?? null;
  }

  private get(id: string): Terminal {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new NotFoundError("Cette session de terminal est fermée.");
    return terminal;
  }

  private output(terminal: Terminal, data: string): void {
    if (!data) return;
    terminal.activeAt = this.now();
    terminal.scrollback = (terminal.scrollback + data).slice(-SCROLLBACK_CHARS);
    for (const listener of terminal.listeners) listener({ type: "output", data });
  }

  private end(terminal: Terminal, reason: string): void {
    if (!this.terminals.delete(terminal.view.id)) return;
    terminal.channel.end();
    terminal.client.end();
    for (const listener of terminal.listeners) listener({ type: "closed", reason });
    terminal.listeners.clear();
    this.log(`Terminal ${terminal.view.id} of ${terminal.email} on ${terminal.view.address} closed: ${reason}`);
  }
}
