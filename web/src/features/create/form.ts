// The wizard's one TanStack Form: values for every step, the zod schema of
// each step's fields, and the derived values the steps and submit share.
import { useForm, type ReactFormExtendedApi } from '@tanstack/react-form'
import { useState } from 'react'
import { z } from 'zod'
import type { ShareScope } from '../../model/contracts/catalog'
import { copy } from '../../copy'
import {
  appNameProblem,
  isValidImageReference,
  suggestUrlName,
  urlNameFromRepository,
  type CreateEntry,
  type PickedRepository,
} from '../../model/create'
import { businessTemplateById } from './templates'

export const INTENT_MAX = 8000

/** The browser's maxlength counts UTF-16 units and silently clips pasted text. */
export function intentOverflow(intent: string): number {
  if (intent.length <= INTENT_MAX) return 0
  let length = 0
  for (const _ of intent) length++
  return Math.max(0, length - INTENT_MAX)
}

export interface CreateValues {
  /** Step 0 choice; the image entry is chosen from 詳しい人向け. */
  entry: Exclude<CreateEntry, 'ai'> | undefined
  imageRef: string
  /** 作ったコードから: the picked repository. */
  repository: PickedRepository | undefined
  repositoryFilter?: string
  repositoryLimit?: number
  /** Build-session entry: 「やりたいこと」 on Step 0 only. */
  intent: string
  /** Business template or the framework selected for an empty app. */
  templateId: string | undefined
  /** Defaults actually offered, including their language, for comparing edits after a reload. */
  templateDefaults?: { displayName: string; description: string }
  displayName: string
  description: string
  tags: string[]
  tagDraft: string
  /** The owner group; '' = 自分だけ, no group (ひな形 only, where the Project allows it: `ownerChoiceAllowed`). */
  groupId: string
  /** "URL になる名前"; opening the editor alone does not override the suggestion. */
  urlName: string
  urlNameEdited: boolean
  /** Stable random suggestion for names without a reading, independent of manual edits. */
  urlNameFallback?: string
  scope: ShareScope
  /** null = untouched: the owner group. */
  shareGroupIds: string[] | null
}

export function repositoryDisplayName(repository: PickedRepository | undefined): string {
  return repository?.fullName.split('/').at(-1) ?? ''
}

export function commitTagDraft(form: CreateFormApi): void {
  const { tags, tagDraft } = form.state.values
  if (!tagDraft) return
  const next = new Set(tags)
  for (const part of tagDraft.split(/[,、，]/)) {
    const tag = part.trim()
    if (tag) next.add(tag)
  }
  if (next.size > tags.length) form.setFieldValue('tags', [...next])
  form.setFieldValue('tagDraft', '')
}

export function initialValues(groupId: string): CreateValues {
  const urlNameFallback = suggestUrlName('')
  return {
    entry: undefined,
    imageRef: '',
    repository: undefined,
    intent: '',
    templateId: undefined,
    displayName: '',
    description: '',
    tags: [],
    tagDraft: '',
    groupId,
    urlName: urlNameFallback,
    urlNameFallback,
    urlNameEdited: false,
    // Without an owner group there is no group to share with by default: the app starts private.
    scope: groupId ? 'group' : 'private',
    shareGroupIds: null,
  }
}

/**
 * Whether the wizard may create into this owner choice: a group the caller belongs to, or 自分だけ ('') from a
 * ひな形 when the Project does not require a group. Build sessions and every other entry keep needing a group.
 */
export function ownerChoiceAllowed(
  groupId: string,
  entry: CreateValues['entry'],
  context: { requireDepartment: boolean; memberGroupIds: ReadonlySet<string> }
): boolean {
  return groupId ? context.memberGroupIds.has(groupId) : !context.requireDepartment && entry === 'template'
}

/** Step 0: the 詳しい人向け image reference. */
export const startSchema = z.object({
  imageRef: z.string().trim().superRefine((value, context) => {
    if (!value) context.addIssue({ code: 'custom', message: copy.create.advanced.imageRequired })
    else if (!isValidImageReference(value)) context.addIssue({ code: 'custom', message: copy.create.advanced.imageInvalid })
  }),
})

/** Step 1: name, URL name and owner group; plus the entry's own first question. */
export const detailsSchema = z.object({
  displayName: z.string().trim().min(1, { error: () => copy.create.details.nameRequired }),
  urlName: z.string().superRefine((value, context) => {
    const problem = appNameProblem(value)
    const messages = {
      empty: copy.create.details.urlNameEmpty,
      tooLong: copy.create.details.urlNameTooLong,
      invalid: copy.create.details.urlNameInvalid,
      reserved: copy.create.details.urlNameReserved,
    }
    if (problem) context.addIssue({ code: 'custom', message: messages[problem] })
  }),
  repository: z.custom<PickedRepository | undefined>((value) => value !== undefined, { error: () => copy.create.existing.required }),
})

/** Step 1's owner check: 自分だけ ('') only where `ownerChoiceAllowed` offers it. */
export function ownerGroupError(groupId: string, personalAllowed: boolean): string | undefined {
  return groupId || personalAllowed ? undefined : copy.create.details.groupNone
}

/** Step 2's group check: a group share names its groups; without an owner group (自分だけ) none is implied. */
export function shareGroupsError(values: Pick<CreateValues, 'scope' | 'shareGroupIds' | 'groupId'>): string | undefined {
  if (values.scope !== 'group') return undefined
  return effectiveShareGroupIds(values).length > 0 ? undefined : copy.create.share.groupRequired
}

/** Fields checked before leaving each step (the entry adds its own on Step 1). */
export function stepFields(step: number, entry: CreateValues['entry']): Array<keyof CreateValues> {
  if (step === 1) {
    return [
      ...(entry === 'existing' ? (['repository'] as const) : []),
      'displayName',
      'groupId',
      'urlName',
    ]
  }
  if (step === 2) return ['shareGroupIds']
  return []
}

/** The null-means-owner-group rule of `shareGroupIds`. */
export function effectiveShareGroupIds(values: Pick<CreateValues, 'shareGroupIds' | 'groupId'>): string[] {
  return values.shareGroupIds ?? (values.groupId ? [values.groupId] : [])
}

/** First message of a field's errors (zod issues, strings, or nested arrays). */
export function firstError(errors: readonly unknown[]): string | undefined {
  for (const error of errors) {
    if (typeof error === 'string' && error) return error
    if (Array.isArray(error)) {
      const nested = firstError(error)
      if (nested) return nested
    } else if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
      return error.message
    }
  }
  return undefined
}

/** The wizard form: no form-level validators; each field carries its step schema's slice. */
export type CreateFormApi = ReactFormExtendedApi<
  CreateValues,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  never
>

export function useCreateForm(groupId: string, restored?: CreateValues): CreateFormApi {
  // Fixed for the page's lifetime: changed defaults would reset the answers
  // (and the suggested URL name is random for names without letters).
  const [defaultValues] = useState(() => {
    if (!restored) return initialValues(groupId)
    if (restored.urlNameFallback) return restored
    const generated = !restored.urlNameEdited && /^app-[0-9a-f]{6}$/.test(restored.urlName)
    return { ...restored, urlNameFallback: generated ? restored.urlName : suggestUrlName('') }
  })
  return useForm({ defaultValues })
}

/**
 * Keeps "URL になる名前" automatic until the user changes the value.
 * The suggestion comes from the picked repository (作ったコードから), else from the name;
 * a kanji-only name on a business template takes the template's English word.
 */
export function syncUrlName(form: CreateFormApi): void {
  const values = form.state.values
  if (values.urlNameEdited) return
  const next = suggestedUrlName(values)
  if (next !== values.urlName) form.setFieldValue('urlName', next)
}

export function suggestedUrlName(values: Pick<CreateValues, 'entry' | 'repository' | 'templateId' | 'displayName' | 'urlNameFallback'>): string {
  if (values.entry === 'existing' && values.repository) return urlNameFromRepository(values.repository.fullName)
  const urlWord = values.entry === 'template' ? businessTemplateById(values.templateId)?.urlWord : undefined
  const fallback = urlWord ?? values.urlNameFallback
  return suggestUrlName(values.displayName, fallback ? () => fallback : undefined)
}
