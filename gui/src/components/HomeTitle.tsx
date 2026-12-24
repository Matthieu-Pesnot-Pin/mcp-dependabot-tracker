import { useCallback, useState, type MouseEvent, type ReactNode } from 'react'
import { Icon } from './Icon'
import { Sheet } from './Sheet'

/**
 * Titre de l'accueil, précédé de l'icône des tags avec `isTag`. Avec
 * `navigation`, sur téléphone, il ouvre la feuille des catégories, qu'un lien
 * suivi referme.
 */
export function HomeTitle({ title, isTag = false, navigation }: { title: string; isTag?: boolean; navigation: ReactNode }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const icon = isTag && <Icon name="tag" size={20} />
  const className = `page-title${isTag ? ' page-title-tag' : ''}`

  if (!navigation) {
    return (
      <h1 className={className}>
        {icon}
        {title}
      </h1>
    )
  }

  function onClick(event: MouseEvent) {
    if ((event.target as Element).closest('a')) close()
  }

  return (
    <>
      <h1 className={className}>
        <button type="button" className="title-button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
          {icon}
          <span className="title-button-text">{title}</span>
          <Icon name="chevron-down" size={18} className="title-button-chevron" />
        </button>
      </h1>
      {open && (
        <Sheet label="Catégories" onClose={close}>
          <div onClick={onClick}>{navigation}</div>
        </Sheet>
      )}
    </>
  )
}
