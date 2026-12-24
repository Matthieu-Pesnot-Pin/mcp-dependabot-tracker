import type { AuditTarget } from '@shared/schemas/api.schema'

/** Libellé de l'audit selon les dépôts visés. */
export const TARGET_LABELS: Record<AuditTarget['kind'], string> = {
  all: 'Auditer tout',
  category: 'Auditer la catégorie',
  tag: 'Auditer le tag',
  queue: 'Auditer la file',
}
