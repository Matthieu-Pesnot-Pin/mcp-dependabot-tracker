import type { IncomingMessage } from "http";
import type { Duplex } from "stream";
import { WebSocketServer, type WebSocket } from "ws";
import { TerminalClientMessageSchema } from "../../shared/schemas/terminal.schema.js";
import { terminalAccount, type Auth } from "../core/auth.js";
import type { TerminalAttachment, TerminalManager } from "../core/terminals.js";

const STREAM_PATH = /^\/api\/terminals\/(term-[0-9a-f]+)\/stream$/;

/** Intervalle des pings et de la relecture de la session de l'interface. */
const CHECK_MS = 30_000;

/** Octets en attente d'envoi au-delà desquels la lecture du shell est suspendue. */
const HIGH_WATER_BYTES = 1 << 20;

const MAX_MESSAGE_BYTES = 1 << 20;

export interface TerminalStreamContext {
  auth: Auth;
  terminals: TerminalManager;
  /** Adresse publique du serveur (APP_URL), seule origine admise. */
  appUrl: string;
  logError: (message: string) => void;
}

function refuse(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Gestionnaire `upgrade` du serveur HTTP : seule la WebSocket d'un terminal est
 * acceptée, depuis l'adresse publique du serveur, avec la session d'un compte à
 * double authentification et un ticket délivré à ce compte pour ce terminal.
 */
export function terminalUpgradeHandler(ctx: TerminalStreamContext): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const id = STREAM_PATH.exec(url.pathname)?.[1];
    if (!id) return refuse(socket, 404, "Not Found");
    if (req.headers.origin !== ctx.appUrl) return refuse(socket, 403, "Forbidden");
    const headers = new Headers({ cookie: req.headers.cookie ?? "" });
    const account = await terminalAccount(ctx.auth, headers);
    if (!account) return refuse(socket, 401, "Unauthorized");
    if (!account.twoFactor || !ctx.terminals.redeemTicket(url.searchParams.get("ticket") ?? "", id, account)) return refuse(socket, 403, "Forbidden");
    sockets.handleUpgrade(req, socket, head, (ws) => bind(ws, id, headers));
  }

  function bind(ws: WebSocket, id: string, headers: Headers): void {
    let attachment: TerminalAttachment | undefined;
    ws.on("error", () => ws.terminate());
    try {
      attachment = ctx.terminals.attach(id, (message) => {
        ws.send(JSON.stringify(message), () => {
          if (ws.bufferedAmount < HIGH_WATER_BYTES) attachment?.hold(false);
        });
        if (message.type === "closed") ws.close(1000);
        else if (ws.bufferedAmount >= HIGH_WATER_BYTES) attachment?.hold(true);
      });
    } catch (err: any) {
      ws.send(JSON.stringify({ type: "closed", reason: err.message }));
      ws.close(1000);
      return;
    }

    let alive = true;
    ws.on("pong", () => (alive = true));
    const timer = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
      terminalAccount(ctx.auth, headers).then(
        (account) => {
          if (!account?.twoFactor) ctx.terminals.closeById(id, "Session de l'interface fermée.");
        },
        (err) => ctx.logError(`Session check of terminal ${id} failed: ${err?.stack ?? err}`)
      );
    }, CHECK_MS);

    ws.on("message", (raw) => {
      let message: unknown;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return ws.close(1007, "Invalid JSON");
      }
      const parsed = TerminalClientMessageSchema.safeParse(message);
      if (!parsed.success) return ws.close(1008, "Invalid message");
      try {
        if (parsed.data.type === "input") ctx.terminals.write(id, parsed.data.data);
        else ctx.terminals.resize(id, parsed.data.cols, parsed.data.rows);
      } catch {
        ws.close(1000);
      }
    });
    ws.on("close", () => {
      clearInterval(timer);
      attachment?.detach();
    });
  }

  return (req, socket, head) => {
    const onError = () => socket.destroy();
    socket.on("error", onError);
    upgrade(req, socket, head).catch((err: any) => {
      ctx.logError(`Terminal stream failed: ${err?.stack ?? err}`);
      refuse(socket, 500, "Internal Server Error");
    });
  };
}
