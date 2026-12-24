import { useState } from 'react'
import { showError } from '../store/useNotice'
import { api } from '../utils/api'

/** Relit tout de suite les données GitHub de tous les dépôts ; `busy` est vrai pendant la lecture. */
export function useSync(): { busy: boolean; sync: () => Promise<void> } {
  const [busy, setBusy] = useState(false)

  async function sync() {
    setBusy(true)
    try {
      await api.syncRepos()
    } catch (err) {
      showError(err)
    } finally {
      setBusy(false)
    }
  }

  return { busy, sync }
}
