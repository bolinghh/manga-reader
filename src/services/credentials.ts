import { invoke, isTauri } from '@tauri-apps/api/core'

export type CredentialKey =
  | 'deepl'
  | 'tencent'
  | 'libretranslate'
  | 'compatible'
  | 'indextranslate'
  | 'mymemory-email'

const ALL_KEYS: CredentialKey[] = [
  'deepl',
  'tencent',
  'libretranslate',
  'compatible',
  'indextranslate',
  'mymemory-email',
]

export async function getStoredCredential(key: CredentialKey): Promise<string> {
  if (!isTauri()) return ''
  try {
    const value = await invoke<string | null>('get_stored_credential', { key })
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

export async function setStoredCredential(key: CredentialKey, value: string): Promise<void> {
  if (!isTauri()) return
  if (!value.trim()) {
    await deleteStoredCredential(key)
    return
  }
  await invoke('set_stored_credential', { key, value: value.trim() })
}

export async function deleteStoredCredential(key: CredentialKey): Promise<void> {
  if (!isTauri()) return
  await invoke('delete_stored_credential', { key }).catch(() => undefined)
}

export async function clearAllStoredCredentials(): Promise<void> {
  if (!isTauri()) return
  await Promise.all(ALL_KEYS.map((key) => deleteStoredCredential(key)))
}
