import type { operationsTextJa } from './copy'

export const operationsTextEn: typeof operationsTextJa = {
  label: (name: string) => `Work on ${name}`,
  none: 'You have no work assigned on this app.',
  noneBody: 'Ask a project administrator when you need to work on it.',
}
