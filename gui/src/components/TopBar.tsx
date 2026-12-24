import type { ReactNode } from 'react'
import { useLogout } from '../hooks/useLogout'
import { useAuth } from '../store/useAuth'
import { hrefs } from '../utils/router'
import { Icon } from './Icon'

/**
 * Barre supérieure : marque (lien vers l'accueil), déconnexion et action
 * contextuelle. `compact` réduit la marque à son logo et retire la déconnexion.
 */
export function TopBar({ action, compact = false }: { action?: ReactNode; compact?: boolean }) {
  const status = useAuth((state) => state.status)
  const logout = useLogout()
  const email = status.kind === 'signed-in' ? status.user.email : ''

  return (
    <header className="topbar">
      <a className="brand" href={hrefs.home()} aria-label="Dependabot Tracker">
        <span className="brand-mark">
          <Icon name="shield-check" />
        </span>
        {!compact && 'Dependabot Tracker'}
      </a>
      <div className="spacer" />
      {!compact && (
        <button type="button" className="button button-secondary button-icon" onClick={logout} aria-label="Se déconnecter" title={`Se déconnecter\n${email}`}>
          <Icon name="log-out" />
        </button>
      )}
      {action}
    </header>
  )
}
