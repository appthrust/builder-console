import type { LinkProps } from '@tanstack/react-router'
import { X } from 'lucide-react'
import { copy } from '../../copy'
import { HrefLink } from '../../ui'

export function ClearSearchLink({ href, inputId, state }: { href: string; inputId: string; state?: LinkProps['state'] }) {
  return (
    <HrefLink
      href={href}
      state={state}
      className="inline-flex min-h-10 shrink-0 items-center gap-1 text-sm text-stone-500 hover:text-stone-800 hover:underline"
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        document.getElementById(inputId)?.focus()
      }}
    >
      <X aria-hidden className="size-4" />{copy.home.searchClear}
    </HrefLink>
  )
}
