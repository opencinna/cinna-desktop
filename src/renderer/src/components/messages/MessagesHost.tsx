import { useMessageEvents, useMessagesSupportLoader, useUserMessageEvents } from '../../hooks/useMessages'

/**
 * User messages, app-wide: the profile's support answer and re-reading the
 * pending sends when main says one changed. Mounted once, beside the
 * artifacts host. Renders nothing.
 */
export function MessagesHost(): null {
  useMessagesSupportLoader()
  useMessageEvents()
  useUserMessageEvents()
  return null
}
