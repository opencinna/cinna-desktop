/**
 * Which element scrolls each mounted chat transcript, by chat id. For code
 * outside the transcript that moves it the way a user would (the external
 * controller's scroll), without reaching into MessageStream.
 */

const scrollers = new Map<string, HTMLElement>()

/** Register `el` as `chatId`'s transcript scroller; the returned function unregisters it (only if still the same element). */
export function registerTranscriptScroller(chatId: string, el: HTMLElement): () => void {
  scrollers.set(chatId, el)
  return () => {
    if (scrollers.get(chatId) === el) scrollers.delete(chatId)
  }
}

/** The mounted transcript scroller of `chatId`, or null. */
export function getTranscriptScroller(chatId: string): HTMLElement | null {
  return scrollers.get(chatId) ?? null
}
