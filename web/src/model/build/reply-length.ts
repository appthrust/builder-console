export const REPLY_LIMIT = 4000

/** The conversation limit counts Unicode code points, not UTF-16 code units. */
export function replyOverflow(message: string): number {
  if (message.length <= REPLY_LIMIT) return 0
  let count = 0
  for (const _ of message) count++
  return Math.max(0, count - REPLY_LIMIT)
}
