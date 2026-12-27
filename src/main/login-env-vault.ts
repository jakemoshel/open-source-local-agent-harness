import { safeStorage } from 'electron'
import type { LoginEnvVault } from './paths'

/** Keychain-backed. The async calls keep the main thread free even while macOS asks the owner to allow access. Use after app ready. */
async function assertAvailable(): Promise<void> {
  // Linux without a password manager "encrypts" with a key that is public.
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') throw new Error('No password manager')
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Encryption is not available')
}

export const loginEnvVault: LoginEnvVault = {
  encrypt: async (text) => { await assertAvailable(); return safeStorage.encryptStringAsync(text) },
  decrypt: async (data) => { await assertAvailable(); return (await safeStorage.decryptStringAsync(data)).result }
}
