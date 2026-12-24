import { useSync } from '../hooks/useSync'
import { Icon } from './Icon'

/** Relit tout de suite les données GitHub de tous les dépôts ; l'accueil les affiche à sa lecture suivante. */
export function SyncButton() {
  const { busy, sync } = useSync()
  return (
    <button type="button" className="button button-secondary" onClick={() => void sync()} disabled={busy}>
      <Icon name="refresh-cw" className={busy ? 'spin' : undefined} />
      Synchroniser maintenant
    </button>
  )
}
