/** Platform capabilities supplied by the composition root before starting core services.
 * This module must remain importable under plain Node. Never default to Electron.
 */
export interface RuntimeHost {
  getPath(name: 'userData' | 'home'): string
  getVersion(): string
  getAppPath(): string
  readonly isPackaged: boolean
  readonly resourcesPath: string
  http: { fetch(input: string, init?: RequestInit): Promise<Response> }
  keystore: {
    isEncryptionAvailable(): boolean
    /** Strong storage policy for service credentials; does not change legacy key decoding. */
    isSecureStorageAvailable(): boolean
    encryptString(plaintext: string): Promise<Buffer>
    decryptString(encrypted: Buffer): Promise<string>
    /**
     * Resolves availability once the platform keystore can answer (the desktop
     * awaits it after Electron's `ready`). The two availability getters throw
     * until it has resolved.
     */
    prepare(): Promise<void>
  }
  resolveProxy(url: string): Promise<string>
  resolvePackageFile(specifier: string): string
  nodeRuntime(): { command: string; args: string[]; env: Record<string, string> }
  onShutdown(listener: () => void): void
  /**
   * Optional image operations. A host without them (the plain-Node hub) gets
   * no resized thumbnails; callers fall back to the original bytes or refuse.
   */
  images?: {
    /** `bytes` scaled to fit `maxSide`×`maxSide`, re-encoded; null when the host cannot decode them. */
    thumbnail(bytes: Buffer, maxSide: number): { bytes: Buffer; mimeType: string } | null
  }
  /**
   * Optional user-presence check (Credentials Lock). `prompt` resolves true only when the
   * user confirmed; a refusal, cancel or failure resolves false and never rejects. A host
   * without it (the plain-Node hub) can never unlock a locked agent's credentials.
   * `holdMs`: a test host's shorter broker hold; absent means the 90 s default.
   */
  presence?: {
    readonly method: 'system' | 'in-app'
    prompt(reason: string): Promise<boolean>
    readonly holdMs?: number
  }
  /**
   * Optional native file dialogs over the focused window (Credentials Lock: Replace… for a
   * Secret file, Save a copy…). Each resolves the chosen path, or null when the user closed the
   * dialog; it never rejects. A host without them (the plain-Node hub) answers `not_supported`.
   */
  dialogs?: {
    openFile(options: { title: string }): Promise<string | null>
    saveFile(options: { title: string; defaultName: string }): Promise<string | null>
  }
  shell: {
    openExternal(url: string): Promise<void>
    openPath(path: string): Promise<string>
    showItemInFolder(path: string): void
    trashItem(path: string): Promise<void>
  }
}

let installed: RuntimeHost | undefined

export function installRuntimeHost(host: RuntimeHost): void {
  installed = host
}

/** Lazy forwarding keeps imports side-effect free; capabilities resolve at use time. */
export const runtimeHost: RuntimeHost = new Proxy({} as RuntimeHost, {
  get(_target, key: keyof RuntimeHost) {
    if (!installed) throw new Error('Runtime host is not installed. Install it before starting core services.')
    const value = installed[key]
    return typeof value === 'function' ? value.bind(installed) : value
  }
})
