import { z } from "zod";
import type { DeployServer } from "./deploy.schema.js";

/**
 * Ce qui empêche d'ouvrir un terminal : compte sans double authentification,
 * dépôt sans serveur, clé du serveur révoquée, connexion pas encore testée.
 */
export type TerminalBlocker = "two_factor" | "no_server" | "key_revoked" | "untested";

/** Session de terminal d'un compte sur le serveur de déploiement d'un dépôt. */
export interface TerminalView {
  id: string;
  serverName: string;
  /** Connexion au format `utilisateur@hôte:port`. */
  address: string;
  username: string;
  openedAt: string;
}

export interface RepoTerminalResponse {
  blocker: TerminalBlocker | null;
  server: DeployServer | null;
  /** Session ouverte par le compte sur ce dépôt, null sans session. */
  terminal: TerminalView | null;
  /** Durée sans activité, en minutes, après laquelle une session est fermée. */
  idleMinutes: number;
}

/** Ticket à usage unique qui ouvre la WebSocket de la session `terminalId`. */
export interface TerminalTicketResponse {
  terminalId: string;
  ticket: string;
}

/** Dimensions d'un terminal, en caractères. */
export const TerminalSizeSchema = z.object({ cols: z.number().int().min(2).max(500), rows: z.number().int().min(2).max(200) });

/** Messages du navigateur vers le serveur, sur la WebSocket d'un terminal. */
export const TerminalClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string() }),
  TerminalSizeSchema.extend({ type: z.literal("resize") }),
]);

export type TerminalClientMessage = z.infer<typeof TerminalClientMessageSchema>;

/**
 * Messages du serveur vers le navigateur : `replay`, la fin de la sortie déjà
 * produite, envoyée une fois à l'ouverture ; `output`, la sortie en direct ;
 * `closed`, la fin de la session et sa raison.
 */
export type TerminalServerMessage = { type: "replay" | "output"; data: string } | { type: "closed"; reason: string };
