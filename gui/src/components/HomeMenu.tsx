import type { AuditTarget } from '@shared/schemas/api.schema'
import type { AuditScope } from '@shared/schemas/model.schema'
import { useCallback, useState } from 'react'
import { useAuditAll } from '../hooks/useAuditAll'
import { useLogout } from '../hooks/useLogout'
import { useSync } from '../hooks/useSync'
import { TARGET_LABELS } from '../utils/audit-target'
import { hrefs } from '../utils/router'
import { Icon } from './Icon'
import { Sheet, SheetAction, SheetLink } from './Sheet'

/**
 * Menu « ⋮ » de l'accueil sur téléphone : synchroniser, auditer `target` sur
 * l'un des deux périmètres (absent quand `target` est null), ouvrir les réglages,
 * se déconnecter. Le bouton tourne pendant une synchronisation ou une série d'audits.
 */
export function HomeMenu({ target }: { target: AuditTarget | null }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const { busy, sync } = useSync()
  const { running, starting, start } = useAuditAll()
  const logout = useLogout()

  function audit(scope: AuditScope, target: AuditTarget) {
    close()
    void start(scope, target)
  }

  return (
    <>
      <button type="button" className="bar-button" aria-label="Menu" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        {busy || running ? <Icon name="loader-circle" size={22} className="spin text-accent" /> : <Icon name="ellipsis-vertical" size={22} />}
      </button>
      {open && (
        <Sheet label="Menu" onClose={close}>
          <SheetAction
            icon="refresh-cw"
            label={busy ? 'Synchronisation…' : 'Synchroniser maintenant'}
            disabled={busy}
            onClick={() => {
              close()
              void sync()
            }}
          />
          {running ? (
            <SheetAction icon="scan-search" label={`Audit ${running.done}/${running.total}…`} disabled onClick={close} />
          ) : (
            target && (
              <>
                <SheetAction icon="scan-search" label={`${TARGET_LABELS[target.kind]} · production`} disabled={starting} onClick={() => audit('production', target)} />
                <SheetAction icon="scan-search" label={`${TARGET_LABELS[target.kind]} · toutes les dépendances`} disabled={starting} onClick={() => audit('all', target)} />
              </>
            )
          )}
          <div className="sheet-divider" />
          <SheetLink icon="settings" label="Réglages" href={hrefs.settings()} onClick={close} />
          <SheetAction icon="log-out" label="Se déconnecter" onClick={logout} />
        </Sheet>
      )}
    </>
  )
}
