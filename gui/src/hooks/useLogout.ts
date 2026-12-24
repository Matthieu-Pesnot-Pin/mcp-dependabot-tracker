import { useAuth } from '../store/useAuth'
import { useNotice } from '../store/useNotice'

/** Ferme la session ; un échec s'affiche en message bref. */
export function useLogout(): () => void {
  const signOut = useAuth((state) => state.signOut)
  const showNotice = useNotice((state) => state.show)
  return () => {
    signOut().catch((err: unknown) => showNotice('error', `Déconnexion impossible : ${err instanceof Error ? err.message : String(err)}`))
  }
}
