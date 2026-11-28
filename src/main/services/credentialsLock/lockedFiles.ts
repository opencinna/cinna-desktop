/**
 * Credentials Lock (R6): the filenames of the Secret files a folder agent keeps under the lock —
 * its attached local `file` records' — for the prompt's list of protected files. Reads Desktop
 * State and the record metadata only (never a value), so the prompt builders can call it without
 * the credential service. Never throws: an unreadable state lists nothing.
 *
 * Core module: no Electron.
 */
import { desktopStateService } from '../localAgents/desktopStateService'
import { credentialDto, serviceCredentialRepo } from '../../db/serviceCredentials'

export function lockedFileNames(agent: { path: string; kind: 'kit' | 'bare' }): string[] {
  try {
    const refs = desktopStateService.read(agent.path, agent.kind).serviceCredentials?.local ?? []
    const names = new Set<string>()
    for (const { ref } of refs) {
      const row = serviceCredentialRepo.get(ref)
      if (!row || row.origin !== 'local') continue
      const dto = credentialDto(row)
      if (dto.type === 'file' && dto.file?.filename) names.add(dto.file.filename)
    }
    return [...names].sort()
  } catch {
    return []
  }
}
