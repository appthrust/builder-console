import { useEffect } from 'react'

/** Keep each field's editing baseline until its draft is resolved or discarded. */
export function useLiveFields<K extends string>(
  fields: readonly K[],
  base: Record<K, string>,
  latest: Record<K, string>,
  values: Record<K, string>,
  pending: boolean,
  setBase: (next: Record<K, string>) => void,
  setValue: (key: K, value: string) => void,
) {
  const changed = (key: K) => values[key] !== base[key] && values[key] !== latest[key]
  const dirty = fields.some(changed)
  const conflict = dirty && fields.some(key => latest[key] !== base[key] && changed(key))
  useEffect(() => {
    if (pending) return
    let next: Record<K, string> | undefined
    for (const key of fields) {
      if (latest[key] === base[key] || (values[key] !== base[key] && values[key] !== latest[key])) continue
      next ??= { ...base }
      next[key] = latest[key]
      if (values[key] !== latest[key]) setValue(key, latest[key])
    }
    if (next) setBase(next)
  }, [fields, base, latest, values, pending, setBase, setValue])

  const acceptLatest = () => {
    for (const key of fields) {
      if (base[key] !== latest[key]) setValue(key, latest[key])
    }
    setBase(latest)
  }
  return { dirty, conflict, changed, acceptLatest }
}
