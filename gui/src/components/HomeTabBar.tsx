import type { RepoView } from '@shared/schemas/api.schema'
import { hrefs, type HomeTab } from '../utils/router'
import { Icon, type IconName } from './Icon'

function TabLink({ href, icon, label, count, active }: { href: string; icon: IconName; label: string; count: number; active: boolean }) {
  return (
    <a className={`tab-bar-item${active ? ' is-active' : ''}`} href={href} aria-current={active ? 'page' : undefined}>
      <span className="tab-bar-icon">
        <Icon name={icon} size={22} />
        {count > 0 && <span className="tab-bar-count">{count}</span>}
      </span>
      {label}
    </a>
  )
}

/**
 * Barre d'onglets de l'accueil sur téléphone : les projets, la file d'attente,
 * les PR en attente et les dépôts à déployer, avec le nombre de dépôts des trois
 * derniers. `views` exclut les dépôts dépréciés.
 */
export function HomeTabBar({ views, tab }: { views: RepoView[]; tab: HomeTab }) {
  const onProjects = tab.kind === 'category' || tab.kind === 'tag' || tab.kind === 'deprecated'
  return (
    <nav className="tab-bar" aria-label="Listes de dépôts">
      <TabLink href={hrefs.home()} icon="layers" label="Projets" count={0} active={onProjects} />
      <TabLink href={hrefs.queue()} icon="list-todo" label="File" count={views.filter((view) => view.repo.queuedAt !== null).length} active={tab.kind === 'queue'} />
      <TabLink href={hrefs.pulls()} icon="git-pull-request" label="PR" count={views.filter((view) => view.repo.pullRequests.length > 0).length} active={tab.kind === 'pulls'} />
      <TabLink href={hrefs.deploy()} icon="rocket" label="À déployer" count={views.filter((view) => view.repo.deployPendingAt !== null).length} active={tab.kind === 'deploy'} />
    </nav>
  )
}
