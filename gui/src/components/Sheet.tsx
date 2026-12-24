import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './Icon'

/** Feuille en bas d'écran, sur téléphone : le voile ou Échap la ferme. */
export function Sheet({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return createPortal(
    <div className="sheet-veil" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={label}>
        <div className="sheet-handle" />
        {children}
      </div>
    </div>,
    document.body,
  )
}

/** Titre d'une feuille : ce sur quoi portent ses actions. */
export function SheetTitle({ children }: { children: ReactNode }) {
  return <p className="sheet-title">{children}</p>
}

/** Action d'une feuille ; avec `active`, son icône est allumée. */
export function SheetAction({
  icon,
  label,
  onClick,
  disabled = false,
  active = false,
  danger = false,
}: {
  icon: IconName
  label: string
  onClick: () => void
  disabled?: boolean
  active?: boolean
  danger?: boolean
}) {
  return (
    <button type="button" className={`sheet-item${active ? ' is-active' : ''}${danger ? ' is-danger' : ''}`} onClick={onClick} disabled={disabled}>
      <Icon name={icon} size={18} />
      {label}
    </button>
  )
}

/** Lien d'une feuille ; avec `external`, il s'ouvre dans un nouvel onglet. */
export function SheetLink({ icon, label, href, external = false, onClick }: { icon: IconName; label: string; href: string; external?: boolean; onClick: () => void }) {
  return (
    <a className="sheet-item" href={href} onClick={onClick} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
      <Icon name={icon} size={18} />
      {label}
    </a>
  )
}
