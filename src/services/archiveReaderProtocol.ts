import type { ArchivePageMeta } from './archiveCore'
export type ArchiveWorkerRequest =
  | { action: 'open'; id: number; data: ArrayBuffer; name: string }
  | { action: 'read'; id: number; index: number }
export interface ArchiveWorkerResponse { id: number; pages?: ArchivePageMeta[]; data?: ArrayBuffer; error?: string }
