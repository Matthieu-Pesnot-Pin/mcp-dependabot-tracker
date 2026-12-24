import type { RepoView } from '@shared/schemas/api.schema'
import { useCallback, useState } from 'react'
import { useRepoTags } from '../hooks/useRepoTags'
import { showError } from '../store/useNotice'
import { api } from '../utils/api'
import type { TagCount } from '../utils/tags'
import { Icon } from './Icon'
import { TagMenu } from './RepoTags'
import { Sheet, SheetAction, SheetLink, SheetTitle } from './Sheet'

/**
 * Menu « … » d'une ligne de l'accueil sur téléphone : file d'attente, marque « à
 * déployer » et dépréciation avec `withMarks`, puis tags et page GitHub du dépôt.
 */
export function RepoRowMenu({
  view,
  githubServerUrl,
  knownTags,
  withMarks,
  onChanged,
}: {
  view: RepoView
  githubServerUrl: string | null
  knownTags: TagCount[]
  withMarks: boolean
  onChanged: () => void
}) {
  const [shown, setShown] = useState<'actions' | 'tags' | null>(null)
  const close = useCallback(() => setShown(null), [])
  const { repo } = view
  const { saved, toggle } = useRepoTags(repo.id, repo.tags, onChanged)
  const queued = repo.queuedAt !== null
  const deployPending = repo.deployPendingAt !== null

  async function run(action: () => Promise<unknown>) {
    close()
    try {
      await action()
      onChanged()
    } catch (err) {
      showError(err)
    }
  }

  return (
    <>
      <button type="button" className="row-menu-button" aria-label={`Actions de ${repo.id}`} aria-haspopup="dialog" aria-expanded={shown !== null} onClick={() => setShown('actions')}>
        <Icon name="ellipsis" size={20} />
      </button>
      {shown === 'actions' && (
        <Sheet label={`Actions de ${repo.id}`} onClose={close}>
          <SheetTitle>{repo.name}</SheetTitle>
          {withMarks && (
            <>
              <SheetAction
                icon={queued ? 'list-check' : 'list-plus'}
                label={queued ? "Retirer de la file d'attente" : "Ajouter à la file d'attente"}
                active={queued}
                onClick={() => void run(() => (queued ? api.unqueueRepo(repo.id) : api.queueRepo(repo.id)))}
              />
              <SheetAction
                icon="rocket"
                label={deployPending ? 'Retirer de « À déployer »' : 'Marquer à déployer'}
                active={deployPending}
                onClick={() => void run(() => (deployPending ? api.unmarkDeployPending(repo.id) : api.markDeployPending(repo.id)))}
              />
            </>
          )}
          <SheetAction icon="tag" label={saved.length > 0 ? `Tags · ${saved.join(', ')}` : 'Tags'} onClick={() => setShown('tags')} />
          {githubServerUrl && <SheetLink icon="external-link" label="Ouvrir sur GitHub" href={`${githubServerUrl}/${repo.id}`} external onClick={close} />}
          {withMarks && (
            <>
              <div className="sheet-divider" />
              <SheetAction icon="archive" label="Marquer comme déprécié" onClick={() => void run(() => api.deprecateRepo(repo.id))} />
            </>
          )}
        </Sheet>
      )}
      {shown === 'tags' && (
        <Sheet label={`Tags de ${repo.id}`} onClose={close}>
          <SheetTitle>Tags de {repo.name}</SheetTitle>
          <TagMenu tags={saved} known={knownTags} onToggle={(name) => void toggle(name)} />
        </Sheet>
      )}
    </>
  )
}
