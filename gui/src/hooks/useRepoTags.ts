import { useState } from 'react'
import { showError } from '../store/useNotice'
import { api } from '../utils/api'
import { sameTag } from '../utils/tags'

/** Tags d'un dépôt, affichés dès leur modification ; `toggle` ajoute ou retire un tag et l'enregistre aussitôt. */
export function useRepoTags(repoId: string, tags: string[], onChanged: () => void): { saved: string[]; toggle: (name: string) => Promise<void> } {
  const [pending, setPending] = useState<{ base: string; tags: string[] } | null>(null)
  const base = JSON.stringify(tags)
  const saved = pending !== null && pending.base === base ? pending.tags : tags

  async function toggle(name: string) {
    const next = saved.some((own) => sameTag(own, name)) ? saved.filter((own) => !sameTag(own, name)) : [...saved, name]
    setPending({ base, tags: next })
    try {
      await api.setTags(repoId, next)
      onChanged()
    } catch (err) {
      setPending(null)
      showError(err)
    }
  }

  return { saved, toggle }
}
