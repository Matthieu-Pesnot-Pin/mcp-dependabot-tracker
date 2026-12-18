import type { RepoTerminalResponse, TerminalClientMessage, TerminalServerMessage, TerminalView } from '@shared/schemas/terminal.schema'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePolling } from '../../hooks/usePolling'
import { useAuth } from '../../store/useAuth'
import { showError } from '../../store/useNotice'
import { api, ApiError, terminalStreamUrl } from '../../utils/api'
import { relativeTime } from '../../utils/format'
import { hrefs } from '../../utils/router'
import { Icon } from '../Icon'

const POLL_MS = 3000

/** Délai avant une nouvelle tentative, quand la liaison avec une session ouverte est perdue. */
const RECONNECT_MS = 2000

/** Dimensions d'ouverture, remplacées par celles de la page dès la liaison établie. */
const INITIAL_SIZE = { cols: 80, rows: 24 }

const THEME = {
  background: '#090b10',
  foreground: '#c9cedb',
  cursor: '#c9cedb',
  cursorAccent: '#090b10',
  selectionBackground: '#2a3150',
  black: '#1c2029',
  red: '#f0857d',
  green: '#4ade80',
  yellow: '#e3a33b',
  blue: '#8b97ff',
  magenta: '#c792ea',
  cyan: '#5ccfe6',
  white: '#c9cedb',
  brightBlack: '#646b7b',
  brightRed: '#ff9e96',
  brightGreen: '#6ee7a0',
  brightYellow: '#f5c060',
  brightBlue: '#a5afff',
  brightMagenta: '#dcb0f5',
  brightCyan: '#8ae0f0',
  brightWhite: '#eceef3',
}

type Link = 'connecting' | 'open' | 'lost' | 'refused'

interface PaneProps {
  repoId: string
  terminalId: string
  onLink: (link: Link) => void
  onClosed: (reason: string) => void
}

/**
 * Émulateur relié au shell distant par une WebSocket. Une liaison perdue est
 * rétablie tant que la session existe ; une liaison qui n'a jamais abouti est
 * signalée sans nouvelle tentative.
 */
function TerminalPane({ repoId, terminalId, onLink, onClosed }: PaneProps) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = hostRef.current!
    const xterm = new Terminal({
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      theme: THEME,
    })
    const fit = new FitAddon()
    xterm.loadAddon(fit)
    xterm.open(host)
    fit.fit()
    xterm.focus()

    let disposed = false
    let ended = false
    let opened = false
    let replaying = false
    let socket: WebSocket | null = null
    let timer: ReturnType<typeof setTimeout> | undefined

    const send = (message: TerminalClientMessage) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    }
    const end = (reason: string) => {
      ended = true
      onClosed(reason)
    }
    const retry = () => {
      if (disposed || ended) return
      if (!opened) return onLink('refused')
      onLink('lost')
      timer = setTimeout(() => void connect(), RECONNECT_MS)
    }

    async function connect() {
      let ticket: string
      try {
        const issued = await api.terminalTicket(repoId)
        if (disposed) return
        if (issued.terminalId !== terminalId) return end('Session fermée.')
        ticket = issued.ticket
      } catch (err) {
        if (disposed) return
        if (err instanceof ApiError && err.status === 404) return end(err.message)
        return retry()
      }
      socket = new WebSocket(terminalStreamUrl(terminalId, ticket))
      socket.onopen = () => {
        opened = true
        onLink('open')
        fit.fit()
        send({ type: 'resize', cols: xterm.cols, rows: xterm.rows })
      }
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as TerminalServerMessage
        if (message.type === 'closed') return end(message.reason)
        if (message.type === 'output') return xterm.write(message.data)
        // Les réponses de l'émulateur aux séquences déjà jouées ne repartent pas vers le shell.
        replaying = true
        xterm.reset()
        xterm.write(message.data, () => (replaying = false))
      }
      socket.onclose = retry
    }

    void connect()
    const input = xterm.onData((data) => {
      if (!replaying) send({ type: 'input', data })
    })
    const resize = xterm.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }))
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(host)

    return () => {
      disposed = true
      clearTimeout(timer)
      observer.disconnect()
      input.dispose()
      resize.dispose()
      socket?.close()
      xterm.dispose()
    }
  }, [repoId, terminalId, onLink, onClosed])

  return (
    <div className="xterm-frame">
      <div className="xterm-host" ref={hostRef} />
    </div>
  )
}

const LINK_CHIPS: Record<Link, { className: string; text: string }> = {
  connecting: { className: 'is-running', text: 'Connexion…' },
  open: { className: 'is-ok', text: 'Connecté' },
  lost: { className: 'is-idle', text: 'Reconnexion…' },
  refused: { className: 'is-danger', text: 'Liaison impossible' },
}

interface SessionProps {
  repoId: string
  terminal: TerminalView
  idleMinutes: number
  onClosed: (reason: string | null) => void
}

/** Session ouverte : son serveur, l'état de la liaison, « Fermer la session » et le terminal. */
function Session({ repoId, terminal, idleMinutes, onClosed }: SessionProps) {
  const [link, setLink] = useState<Link>('connecting')
  const [closing, setClosing] = useState(false)
  const chip = LINK_CHIPS[link]

  async function close() {
    setClosing(true)
    try {
      await api.closeTerminal(repoId)
      onClosed(null)
    } catch (err) {
      showError(err)
      setClosing(false)
    }
  }

  return (
    <>
      <div className="panel deploy-server">
        <Icon name="server" size={20} className="deploy-server-icon" />
        <div className="deploy-server-text">
          <div className="deploy-server-name">{terminal.serverName}</div>
          <div className="deploy-server-detail">
            {terminal.address} · session ouverte {relativeTime(terminal.openedAt)}
          </div>
        </div>
        <span className={`status-chip ${chip.className}`}>
          <span className="status-dot" />
          {chip.text}
        </span>
        <button type="button" className="button button-secondary" onClick={() => void close()} disabled={closing}>
          <Icon name="x" />
          Fermer la session
        </button>
      </div>
      {link === 'refused' && (
        <p className="banner banner-error terminal-banner">
          La WebSocket du terminal n'a pas pu s'ouvrir. Si le tracker est derrière un reverse proxy, celui-ci doit relayer les WebSockets de /api/terminals/ (voir le README).
        </p>
      )}
      <TerminalPane repoId={repoId} terminalId={terminal.id} onLink={setLink} onClosed={onClosed} />
      <p className="hint-line">
        <Icon name="info" />
        Le terminal s'ouvre dans le dossier personnel de {terminal.username}. La session se ferme d'elle-même après {idleMinutes} min sans activité.
      </p>
    </>
  )
}

function EmptyPanel({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="panel empty deploy-empty">
      <span className="deploy-empty-icon">
        <Icon name="terminal" size={24} />
      </span>
      <div className="deploy-empty-text">
        <p className="deploy-empty-title">{title}</p>
        <p>{children}</p>
      </div>
      {action}
    </div>
  )
}

/** Sans session : « Ouvrir le terminal », ou ce qui l'empêche et où y remédier. */
function NoSession({ repoId, state, reason, onOpened }: { repoId: string; state: RepoTerminalResponse; reason: string | null; onOpened: () => void }) {
  const [opening, setOpening] = useState(false)
  const email = useAuth((auth) => (auth.status.kind === 'signed-in' ? auth.status.user.email : ''))
  const { blocker, server } = state

  async function open() {
    setOpening(true)
    try {
      await api.openTerminal(repoId, INITIAL_SIZE)
      onOpened()
    } catch (err) {
      showError(err)
    } finally {
      setOpening(false)
    }
  }

  if (blocker === 'two_factor') {
    return (
      <EmptyPanel title="Double authentification requise">
        Le terminal est réservé aux comptes qui l'ont activée. Sur le serveur du tracker : <code>mcp-dependabot-tracker user totp {email}</code>
      </EmptyPanel>
    )
  }
  if (blocker === 'no_server' || server === null) {
    return (
      <EmptyPanel
        title="Aucun serveur choisi"
        action={
          <a className="button button-primary" href={hrefs.repoDeploy(repoId)}>
            <Icon name="server" />
            Choisir un serveur
          </a>
        }
      >
        Le terminal s'ouvre sur le serveur de déploiement du dépôt.
      </EmptyPanel>
    )
  }
  if (blocker !== null) {
    return (
      <EmptyPanel
        title={blocker === 'key_revoked' ? 'Clé révoquée' : 'Connexion à tester'}
        action={
          <a className="button button-primary" href={hrefs.settings()}>
            <Icon name="settings" />
            Ouvrir les Réglages
          </a>
        }
      >
        {blocker === 'key_revoked' ? `Installez une nouvelle clé sur ${server.name} pour ouvrir un terminal.` : `Testez la connexion à ${server.name} avant d'ouvrir un terminal.`}
      </EmptyPanel>
    )
  }
  return (
    <>
      <EmptyPanel
        title={reason ?? 'Aucune session ouverte'}
        action={
          <button type="button" className="button button-primary" onClick={() => void open()} disabled={opening}>
            <Icon name="terminal" />
            {opening ? 'Connexion…' : 'Ouvrir le terminal'}
          </button>
        }
      >
        Le terminal s'ouvre sur {server.name}, en tant que {server.username} ({server.username}@{server.host}:{server.port}).
      </EmptyPanel>
      <p className="hint">Le serveur est celui de l'onglet Déploiement.</p>
    </>
  )
}

/** Onglet « Terminal » d'un dépôt : un shell interactif sur son serveur de déploiement. */
export function TerminalTab({ repoId }: { repoId: string }) {
  const polled = usePolling(`terminal:${repoId}`, () => api.getTerminal(repoId), POLL_MS)
  const { reload } = polled
  /** Dernière session terminée dans cette page : la relecture suivante peut encore la donner ouverte. */
  const [ended, setEnded] = useState<{ id: string; reason: string | null } | null>(null)
  const state = polled.data
  const terminal = state?.terminal ?? null
  const terminalId = terminal?.id ?? null

  const onClosed = useCallback(
    (reason: string | null) => {
      if (terminalId !== null) setEnded({ id: terminalId, reason })
      reload()
    },
    [terminalId, reload]
  )

  if (!state) return <p className={polled.error ? 'error-text' : 'muted'}>{polled.error ?? 'Chargement du terminal…'}</p>
  if (terminal && terminal.id !== ended?.id) return <Session key={terminal.id} repoId={repoId} terminal={terminal} idleMinutes={state.idleMinutes} onClosed={onClosed} />
  return <NoSession repoId={repoId} state={state} reason={ended?.reason ?? null} onOpened={reload} />
}
