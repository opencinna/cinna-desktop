/**
 * Buttons at the agent header's size, for cards that act like it (the Inbox
 * message card, the message send-approval card). Disabled through
 * `aria-disabled`, so a busy button keeps its focus and its title.
 */

/** The agent header's secondary button (`ExternalAgentPage`). */
export const HEADER_BUTTON =
  'ambient-button flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)] aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent'
/** The agent header's primary button, the same size as {@link HEADER_BUTTON}. */
export const HEADER_PRIMARY =
  'ambient-button flex items-center gap-1.5 rounded-md border border-transparent bg-[var(--color-accent)] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-[var(--color-accent)]'
/**
 * A split button, drawn like the local agent header's **Quick actions**
 * (`QuickActionsMenu`): one bordered box, the main step on the left, a
 * chevron half after a divider that opens the rest as a menu.
 */
export const SPLIT_SHELL = 'ambient-button flex shrink-0 items-stretch rounded-md border border-[var(--color-border)] text-xs font-medium text-[var(--color-text)]'
export const SPLIT_MAIN =
  'flex items-center gap-1.5 rounded-l-md px-3 py-1.5 transition-colors hover:bg-[var(--color-bg-hover)] aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent'
export const SPLIT_CHEVRON =
  'flex items-center rounded-r-md border-l border-[var(--color-border)] px-1.5 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] aria-expanded:bg-[var(--color-bg-hover)]'
/** The split button's chevron alone (the Inbox card once it has settled and only Mute is left). */
export const CHEVRON_ONLY =
  'ambient-button flex shrink-0 items-center self-stretch rounded-md border border-[var(--color-border)] px-1.5 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] aria-expanded:bg-[var(--color-bg-hover)]'
/**
 * The primary split button (the message send card's Send): the same box as
 * {@link SPLIT_SHELL}, filled with the accent, white text, a light divider.
 */
export const SPLIT_PRIMARY_SHELL = 'ambient-button flex shrink-0 items-stretch rounded-md border border-transparent bg-[var(--color-accent)] text-xs font-medium text-white'
export const SPLIT_PRIMARY_MAIN =
  'flex items-center gap-1.5 rounded-l-md px-3 py-1.5 transition-colors hover:bg-[var(--color-accent-hover)] aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent'
export const SPLIT_PRIMARY_CHEVRON =
  'flex items-center rounded-r-md border-l border-white/25 px-1.5 text-white transition-colors hover:bg-[var(--color-accent-hover)] aria-expanded:bg-[var(--color-accent-hover)]'

/** Added to `MENU_ITEM` for an item drawn but refusing the click (`aria-disabled`, so it keeps focus and its title). */
export const MENU_ITEM_DISABLED = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent'
/** A line between groups of a split button's menu. */
export const SEPARATOR = 'my-1 border-t border-[var(--color-border)]'
