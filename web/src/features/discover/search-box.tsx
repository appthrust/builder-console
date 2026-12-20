import { Search } from 'lucide-react'
import { useRef, useState } from 'react'
import { copy } from '../../copy'
import { Button } from '../../ui'
import { appSearchTerm } from './search'

/** Typing edits a draft; only submission and explicit clearing change history. */
export function SearchBox({ id, label, placeholder, q, onSearch }: {
  id: string
  label: string
  placeholder?: string
  q: string
  onSearch: (term: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState(q)
  const [followedQ, setFollowedQ] = useState(q)
  if (followedQ !== q) {
    setFollowedQ(q)
    setValue(q)
  }

  return (
    <form
      role="search"
      className="relative"
      onSubmit={(event) => {
        event.preventDefault()
        const term = appSearchTerm(value, window.location.origin)
        setValue(term)
        if (term !== q) onSearch(term)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (value === q && !q) return
        event.preventDefault()
        if (value !== q) setValue(q)
        else onSearch('')
        input.current?.focus()
      }}
    >
      <label htmlFor={id} className="sr-only">{label}</label>
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-stone-400" />
      <input
        ref={input}
        id={id}
        type="search"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={placeholder ?? label}
        autoComplete="off"
        enterKeyHint="search"
        className="block h-12 w-full rounded-lg border border-stone-200 bg-white pr-24 pl-12 text-base text-stone-900 shadow-xs placeholder:text-stone-400 focus:border-accent focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent [&::-webkit-search-cancel-button]:hidden"
      />
      <div className="absolute top-1/2 right-2 -translate-y-1/2">
        <Button type="submit" tone="primary" size="sm">{copy.home.searchSubmit}</Button>
      </div>
    </form>
  )
}
