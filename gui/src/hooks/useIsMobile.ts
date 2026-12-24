import { useSyncExternalStore } from 'react'

/** Largeur sous laquelle l'interface passe en version téléphone, la même que dans index.css. */
const query = window.matchMedia('(max-width: 760px)')

function subscribe(callback: () => void) {
  query.addEventListener('change', callback)
  return () => query.removeEventListener('change', callback)
}

/** Vrai sur un écran de téléphone, suivi à chaque changement de largeur. */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, () => query.matches)
}
