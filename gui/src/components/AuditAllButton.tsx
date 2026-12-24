import type { AuditTarget } from '@shared/schemas/api.schema'
import { useAuditAll } from '../hooks/useAuditAll'
import { TARGET_LABELS } from '../utils/audit-target'
import { Icon } from './Icon'
import { ScopeButton } from './ScopeButton'

/**
 * Audite la branche analysée des dépôts suivis de `target` (tous, une
 * catégorie, un tag ou la file d'attente), sur le périmètre choisi au lancement, avec
 * la progression sur le bouton.
 */
export function AuditAllButton({ target }: { target: AuditTarget }) {
  const { running, starting, start } = useAuditAll()

  if (running) {
    return (
      <button type="button" className="button button-secondary" disabled>
        <Icon name="loader-circle" className="spin" />
        {`Audit ${running.done}/${running.total}…`}
      </button>
    )
  }
  return <ScopeButton variant="secondary" icon="scan-search" label={TARGET_LABELS[target.kind]} disabled={starting} onLaunch={(scope) => void start(scope, target)} />
}
