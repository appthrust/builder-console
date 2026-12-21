import { describe, expect, mock, test } from 'bun:test'
import { YAML } from 'bun'
import { catalogContainsRelease, renderEntry, submitEntry } from './publish-entry'

const template = await Bun.file(new URL('../catalog/entry.yaml', import.meta.url)).text()
const digest = `sha256:${'a'.repeat(64)}`
const nextDigest = `sha256:${'b'.repeat(64)}`

describe('signed Shared HTTP capabilities', () => {
  const key = 'platform.appthrust.io/shared-http-v1'
  const optIn = (version: string) => YAML.stringify({ ...YAML.parse(template), sharedHTTPVersion: YAML.parse(version) })
  const capability = (pin: string) => ({
    web: { image: `ghcr.io/appthrust/builder-console@${pin}`, mode: 'client', background: 'none' },
  })

  test('only the selected new release opts in; stable and candidate history survive subsequent tags', () => {
    const legacy = renderEntry(template, '1.0.0', digest)
    const stored = YAML.parse(legacy.definitionYAML)
    stored.metadata.annotations = { owner: 'original' }
    stored.metadata.labels = { team: 'apps' }
    legacy.definitionYAML = YAML.stringify(stored)
    const stable = renderEntry(optIn('1.1.0'), '1.1.0', nextDigest, legacy)
    const definition = YAML.parse(stable.definitionYAML)
    expect(definition.sharedHTTPVersion).toBeUndefined()
    expect(JSON.parse(definition.metadata.annotations[key])).toEqual({ '1.1.0': capability(nextDigest) })
    expect(stable.versions.filter(v => v.default).map(v => v.name)).toEqual(['1.1.0'])
    expect(renderEntry(optIn('1.1.0'), '1.1.0', nextDigest, stable)).toEqual(stable)

    const pin = '1.2.0-ink.1'
    const candidate = renderEntry(optIn(pin), pin, digest, stable)
    expect(candidate.versions.slice(0, -1)).toEqual(stable.versions)
    expect(candidate.versions.at(-1)).toMatchObject({ default: false, stream: `candidate-${pin}` })
    expect(renderEntry(optIn(pin), pin, digest, candidate)).toEqual(candidate)
    const next = renderEntry(optIn(pin), '1.2.0', digest, candidate)
    const metadata = YAML.parse(next.definitionYAML).metadata
    expect(metadata.annotations.owner).toBe('original')
    expect(metadata.labels).toEqual({ team: 'apps' })
    expect(JSON.parse(metadata.annotations[key])).toEqual({ '1.1.0': capability(nextDigest), [pin]: capability(digest) })
  })

  test('only a normal release withdraws support for a withdrawn version', () => {
    const stable = renderEntry(optIn('1.0.0'), '1.0.0', digest)
    const withdrawing = template.replace('- 0.5.7', '- 1.0.0')
    const pin = renderEntry(withdrawing, '1.1.0-ink.1', nextDigest, stable)
    expect(JSON.parse(YAML.parse(pin.definitionYAML).metadata.annotations[key])).toEqual({ '1.0.0': capability(digest) })
    const next = renderEntry(withdrawing, '1.1.0', nextDigest, pin)
    expect(YAML.parse(next.definitionYAML).metadata.annotations?.[key]).toBeUndefined()
    expect(next.versions.find(v => v.name === '1.0.0')?.served).toBe(false)
  })

  test('refuses retroactive claims, malformed opt-ins and template-supplied evidence', () => {
    const legacy = renderEntry(template, '1.0.0', digest)
    expect(YAML.parse(legacy.definitionYAML).metadata.annotations?.[key]).toBeUndefined()
    expect(() => renderEntry(optIn('1.0.0'), '1.0.0', digest, legacy)).toThrow('already published')
    expect(() => renderEntry(optIn('true'), '1.1.0', digest)).toThrow('sharedHTTPVersion')
    const forged = YAML.parse(template)
    forged.metadata.annotations = { [key]: JSON.stringify({ '1.0.0': capability(digest) }) }
    expect(() => renderEntry(YAML.stringify(forged), '1.1.0', digest, legacy)).toThrow('sharedHTTPVersion')
  })

  test('does not sign corrupt, unknown or mismatched historical evidence', () => {
    const legacy = renderEntry(template, '1.0.0', digest)
    const stored = YAML.parse(legacy.definitionYAML)
    for (const invalid of ['{', 'null', '[]', '{}', { web: true },
      JSON.stringify({ '1.0.0': capability(nextDigest) }), JSON.stringify({ '1.1.0': capability(digest) }),
      JSON.stringify({ '1.0.0': { web: { ...capability(digest).web, mode: 'both' } } }),
    ]) {
      stored.metadata.annotations = { [key]: invalid }
      legacy.definitionYAML = YAML.stringify(stored)
      expect(() => renderEntry(template, '1.1.0', digest, legacy)).toThrow('shared-http-v1')
    }
  })
})

describe('signed Project PostgreSQL requirements', () => {
  const key = 'platform.appthrust.io/project-postgresql-v1'
  const http = 'platform.appthrust.io/shared-http-v1'
  const pin = '0.11.7-ink.3'
  const oldPin = '0.11.7-ink.2'
  const minimum = 1073741824
  const optIn = (projectPostgreSQL: unknown) => YAML.stringify({ ...YAML.parse(template), projectPostgreSQL })
  const requirement = (hash: string, minimumLogicalStorageBytes = minimum) => ({
    database: { image: `ghcr.io/appthrust/builder-console@${hash}`, minimumLogicalStorageBytes },
  })

  test('adds both capabilities only to the new pin without moving users or changing the database defaults', () => {
    const stable = renderEntry(template, '0.10.0', digest)
    const old = renderEntry(YAML.stringify({ ...YAML.parse(template), sharedHTTPVersion: oldPin }), oldPin, digest, stable)
    const before = YAML.parse(old.definitionYAML)
    expect(before.metadata.annotations[key]).toBeUndefined()
    expect(() => renderEntry(optIn({ version: oldPin, minimumLogicalStorageBytes: minimum }), oldPin, digest, old))
      .toThrow('already published')

    const candidate = renderEntry(template, pin, nextDigest, old)
    const after = YAML.parse(candidate.definitionYAML)
    expect(after.projectPostgreSQL).toBeUndefined()
    expect(after.spec.components).toEqual(before.spec.components)
    expect(candidate.versions.slice(0, -1)).toEqual(old.versions)
    expect(candidate.versions.at(-1)).toMatchObject({ name: pin, default: false, served: true, stream: `candidate-${pin}` })
    expect(JSON.parse(after.metadata.annotations[key])).toEqual({ [pin]: requirement(nextDigest) })
    const shared = JSON.parse(after.metadata.annotations[http])
    expect(shared[oldPin]).toEqual(JSON.parse(before.metadata.annotations[http])[oldPin])
    expect(shared[pin].web.image).toBe(requirement(nextDigest).database.image)
    expect(renderEntry(template, pin, nextDigest, candidate)).toEqual(candidate)
    expect(() => renderEntry(template, pin, digest, candidate)).toThrow('different immutable images')
    expect(() => renderEntry(optIn({ version: pin, minimumLogicalStorageBytes: 1 }), pin, nextDigest, candidate))
      .toThrow('immutable PostgreSQL requirement')
    const next = renderEntry(template, '1.0.0', digest, candidate)
    expect(JSON.parse(YAML.parse(next.definitionYAML).metadata.annotations[key])).toEqual({ [pin]: requirement(nextDigest) })
  })

  test('a stable version can request storage without Shared HTTP', () => {
    const source = optIn({ version: '1.0.0', minimumLogicalStorageBytes: 123 })
    const stable = renderEntry(source, '1.0.0', digest)
    const definition = YAML.parse(stable.definitionYAML)
    expect(definition.projectPostgreSQL).toBeUndefined()
    expect(definition.metadata.annotations[http]).toBeUndefined()
    expect(JSON.parse(definition.metadata.annotations[key])).toEqual({ '1.0.0': requirement(digest, 123) })
    expect(renderEntry(source, '1.0.0', digest, stable)).toEqual(stable)
  })

  test('keeps a marked patch out of follow, including retries after the template moves on', () => {
    const legacy = renderEntry(template, '1.0.0', digest)
    const source = optIn({ version: '1.0.1', minimumLogicalStorageBytes: minimum })
    const marked = renderEntry(source, '1.0.1', nextDigest, legacy)
    expect(marked.versions.at(-1)).toMatchObject({ name: '1.0.1', stream: 'pinned-1.0.1', default: true })
    expect(YAML.parse(marked.definitionYAML).spec.versions).toEqual(marked.versions)
    expect(renderEntry(template, '1.0.1', nextDigest, marked)).toEqual(marked)
    const next = renderEntry(template, '1.0.2', digest, marked)
    expect(next.versions.filter(v => v.stream === '1.0').map(v => v.name)).toEqual(['1.0.0', '1.0.2'])
    const index = { schemaVersion: 1, entries: [marked] }
    expect(catalogContainsRelease(index, '1.0.1', nextDigest, true)).toBe(true)
    marked.versions.at(-1)!.stream = '1.0'
    expect(catalogContainsRelease(index, '1.0.1', nextDigest, true)).toBe(false)
    expect(() => renderEntry(source, '1.0.1', nextDigest, marked)).toThrow('stream')
    expect(() => renderEntry(template, pin, digest, marked)).toThrow('stream')
  })

  test('reserves each pin stream even against a withdrawn predecessor', () => {
    for (const [name, stream] of [['1.0.1', 'pinned-1.0.1'], [pin, `candidate-${pin}`]] as const) {
      const legacy = renderEntry(template, '1.0.0', digest)
      const source = optIn({ version: name, minimumLogicalStorageBytes: minimum })
      const marked = renderEntry(source, name, nextDigest, legacy)
      const earlier = marked.versions.find(v => v.name === '1.0.0')!
      earlier.stream = stream
      earlier.served = false
      expect(catalogContainsRelease({ schemaVersion: 1, entries: [marked] }, name, nextDigest, true)).toBe(false)
      expect(() => renderEntry(source, name, nextDigest, marked)).toThrow('stream')
      expect(() => renderEntry(template, '1.1.0', digest, marked)).toThrow('stream')
      legacy.versions.at(-1)!.stream = stream
      expect(() => renderEntry(source, name, nextDigest, legacy)).toThrow('stream')
    }
  })

  test('rejects malformed opt-ins and direct evidence', () => {
    const version = '1.0.0'
    for (const invalid of [null, true, { version }, { version: 'v1.0.0', minimumLogicalStorageBytes: 1 },
      { version, minimumLogicalStorageBytes: 1, provider: 'Neon' },
      ...[0, -1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1].map(minimumLogicalStorageBytes => ({ version, minimumLogicalStorageBytes })),
    ]) {
      expect(() => renderEntry(optIn(invalid), version, digest)).toThrow('projectPostgreSQL')
    }
    const forged = YAML.parse(template)
    forged.metadata.annotations = { [key]: JSON.stringify({ [version]: requirement(digest) }) }
    expect(() => renderEntry(YAML.stringify(forged), version, digest)).toThrow('projectPostgreSQL')
  })

  test('refuses to carry ambiguous, unknown or mismatched historical requirements into a new release', () => {
    const stable = renderEntry(template, '1.0.0', digest)
    const stored = YAML.parse(stable.definitionYAML)
    const valid = JSON.stringify({ '1.0.0': requirement(digest) })
    for (const invalid of ['{', 'null', '[]', '{}', valid.replace('"database":', '"database":{},"database":'),
      JSON.stringify({ '1.1.0': requirement(digest) }), JSON.stringify({ '1.0.0': requirement(nextDigest) }),
      JSON.stringify({ '1.0.0': requirement(digest, 0) }), JSON.stringify({ '1.0.0': { ...requirement(digest), other: {} } }),
    ]) {
      stored.metadata.annotations = { [key]: invalid }
      expect(() => renderEntry(template, '1.1.0', digest, { ...stable, definitionYAML: YAML.stringify(stored) })).toThrow(key)
    }
    stored.metadata.annotations = { [key]: valid }
    stored.spec.versions.at(-1).images.web = requirement(nextDigest).database.image
    expect(() => renderEntry(template, '1.1.0', digest, { ...stable, definitionYAML: YAML.stringify(stored) })).toThrow(key)
  })

  test('only a normal release removes a withdrawn database requirement', () => {
    const stable = renderEntry(optIn({ version: '1.0.0', minimumLogicalStorageBytes: 123 }), '1.0.0', digest)
    const withdrawing = template.replace('- 0.5.7', '- 1.0.0')
    const candidate = renderEntry(withdrawing, '1.1.0-ink.1', nextDigest, stable)
    expect(JSON.parse(YAML.parse(candidate.definitionYAML).metadata.annotations[key])).toEqual({ '1.0.0': requirement(digest, 123) })
    const next = renderEntry(withdrawing, '1.1.0', nextDigest, candidate)
    expect(YAML.parse(next.definitionYAML).metadata.annotations?.[key]).toBeUndefined()
    expect(next.versions.find(v => v.name === '1.0.0')).toMatchObject({ served: false, stream: 'pinned-1.0.0' })
  })
})

describe('renderEntry', () => {
  test('a candidate is explicitly pinnable without moving stable or follow users', () => {
    const version = '0.11.0-ink.1'
    const current = renderEntry(template, '0.10.0', digest)
    const candidate = renderEntry(template, version, nextDigest, current)
    expect(candidate.versions.slice(0, -1)).toEqual(current.versions)
    expect(candidate.versions.at(-1)).toMatchObject({ name: version, stream: `candidate-${version}`, default: false, served: true })
    expect(YAML.parse(candidate.definitionYAML).spec.versions).toEqual(candidate.versions)
    expect(renderEntry(template, version, nextDigest, candidate)).toEqual(candidate)
    expect(() => renderEntry(template, version, nextDigest)).toThrow('published default')
    expect(catalogContainsRelease({ schemaVersion: 1, entries: [candidate] }, version, nextDigest)).toBe(true)
    candidate.versions.at(-1)!.default = true
    expect(catalogContainsRelease({ schemaVersion: 1, entries: [candidate] }, version, nextDigest)).toBe(false)
  })

  test('keeps both catalog floors and every non-version field with the new app image as the only default', () => {
    const entry = renderEntry(template, '0.3.0', digest)
    expect(entry.slug).toBe('builder-console')
    expect(entry.display).toEqual({ category: 'build', icon: 'sparkles' })
    expect(entry.updatePolicy).toEqual({ default: 'pinned', allowed: ['pinned', 'follow'] })
    expect(entry.publishedAt).toBeNull()
    expect(entry.versions).toHaveLength(3)
    const floor = YAML.parse(template)
    expect(floor.spec.versions.map((version: { name: string }) => version.name)).toEqual(['0.1.0', '0.2.0'])
    expect(entry.versions.slice(0, 2)).toEqual(floor.spec.versions.map((version: object) => ({ ...version, default: false, served: true })))
    expect(entry.versions[2]).toEqual({ name: '0.3.0', images: { web: `ghcr.io/appthrust/builder-console@${digest}` }, stream: '0.3', default: true, served: true })
    const definition = YAML.parse(entry.definitionYAML)
    expect({ ...definition.spec, versions: [] }).toEqual({ ...floor.spec, versions: [] })
    expect(definition.spec.versions).toEqual(entry.versions)
    expect(definition.spec.components).toHaveLength(2)
    expect(definition.spec.releaseIdentityEnvPrefix).toBe('BUILDER_CONSOLE')
    expect(definition.spec.dependencies).toEqual([{
      definition: 'directory',
      installPolicy: 'Automatic',
      publicURLEnv: 'BUILDER_CONSOLE_DIRECTORY_PUBLIC_URL',
      urlEnv: 'BUILDER_CONSOLE_DIRECTORY_URL',
    }])
  })

  test('merges persisted history on subsequent tags without mutating it', () => {
    const previous = renderEntry(template, '0.3.0', digest)
    previous.publishedAt = '2026-11-06T00:00:00Z'
    const entry = renderEntry(template, '0.3.1', nextDigest, previous)
    expect(entry.versions.map(version => version.name)).toEqual(['0.1.0', '0.2.0', '0.3.0', '0.3.1'])
    expect(entry.versions.filter(version => version.default).map(version => version.name)).toEqual(['0.3.1'])
    expect(entry.versions.every(version => version.served)).toBe(true)
    expect(entry.versions[2]!.images.web).toBe(`ghcr.io/appthrust/builder-console@${digest}`)
    expect(entry.publishedAt).toBe(previous.publishedAt)
    expect(previous.versions[2]!.default).toBe(true)
  })

  test('repeating an immutable release does not duplicate it', () => {
    const previous = renderEntry(template, '0.3.0', digest)
    expect(renderEntry(template, '0.3.0', digest, previous)).toEqual(previous)
  })

  test('refuses to replace the floor or an existing image digest', () => {
    expect(() => renderEntry(template, '0.1.0', digest)).toThrow('version 0.1.0 already has different immutable images')
    expect(() => renderEntry(template, '0.2.0', digest)).toThrow('version 0.2.0 already has different immutable images')
    const previous = renderEntry(template, '0.3.0', digest)
    expect(() => renderEntry(template, '0.3.0', nextDigest, previous)).toThrow('version 0.3.0 already has different immutable images')
  })

  test('a withdrawn version stays recorded but is not served, and cannot be published', () => {
    const withdrawing = template.replace('- 0.5.7', '- 0.3.0')
    const previous = renderEntry(template, '0.3.0', digest)
    const entry = renderEntry(withdrawing, '0.3.1', nextDigest, previous)
    expect(entry.versions.map(version => [version.name, version.served, version.default])).toEqual([
      ['0.1.0', true, false], ['0.2.0', true, false], ['0.3.0', false, false], ['0.3.1', true, true],
    ])
    expect(entry.versions[2]!.images).toEqual(previous.versions[2]!.images)
    const definition = YAML.parse(entry.definitionYAML)
    expect(definition.withdrawnVersions).toBeUndefined()
    expect(definition.spec.versions).toEqual(entry.versions)
    expect(() => renderEntry(withdrawing, '0.3.0', digest, previous)).toThrow('version 0.3.0 is withdrawn and cannot be published')
    expect(() => renderEntry(template.replace('- 0.5.7', '- latest'), '0.3.1', nextDigest)).toThrow('withdrawnVersions must list SemVer versions')
  })

  test('rejects malformed release coordinates before publication', () => {
    for (const version of ['v0.3.0', '0.3', '01.2.3', '0.3.0+build', '0.3.0-01']) {
      expect(() => renderEntry(template, version, digest)).toThrow('version must be SemVer')
    }
    for (const invalid of ['latest', `sha256:${'0'.repeat(64)}`, `sha256:${'G'.repeat(64)}`]) {
      expect(() => renderEntry(template, '0.3.0', invalid)).toThrow('digest must be a non-placeholder')
    }
  })
})

test('catalog readback requires the exact slug, version and image digest', () => {
  const entry = renderEntry(template, '0.3.0', digest)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.3.0', digest)).toBe(true)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.3.0', nextDigest)).toBe(false)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.3.1', digest)).toBe(false)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [{ ...entry, slug: 'contacts' }] }, '0.3.0', digest)).toBe(false)
  expect(catalogContainsRelease({ entries: [entry] }, '0.3.0', digest)).toBe(false)
})

describe('submitEntry', () => {
  for (const [status, state] of [[202, 'queued'], [200, 'snapshot']] as const) {
    test(`returns the ${state} snapshot without polling when publication returns ${status}`, async () => {
      const fetcher = mock(async (url: string, init: RequestInit) => {
        expect(init.headers).toEqual({ authorization: 'Bearer admin-token', 'content-type': 'application/json' })
        if (url.endsWith('/entries')) {
          expect(init.method).toBe('GET')
          return Response.json({ data: [] })
        }
        if (url.endsWith('/entries/builder-console')) {
          expect(init.method).toBe('PUT')
          expect(JSON.parse(init.body as string)).toEqual(renderEntry(template, '0.3.0', digest))
          return Response.json({})
        }
        expect(url).toBe('https://catalog.example/api/v1/catalog/publish')
        expect(init.method).toBe('POST')
        return Response.json({ id: 'immutable-snapshot', state }, { status })
      })
      expect(await submitEntry(template, '0.3.0', digest, 'https://catalog.example', 'admin-token', fetcher))
        .toEqual({ id: 'immutable-snapshot', state })
      expect(fetcher).toHaveBeenCalledTimes(3)
    })
  }

  for (const [status, publication] of [
    [200, { id: 'snapshot', state: 'queued' }],
    [202, { id: 'snapshot', state: 'snapshot' }],
    [200, { state: 'snapshot' }],
    [200, { id: 'snapshot\nstate=queued', state: 'snapshot' }],
    [202, { id: 'snapshot', state: 'complete' }],
    [500, { error: 'dispatch failed' }],
  ] as const) {
    test(`rejects invalid publication response ${status} ${JSON.stringify(publication)}`, async () => {
      const fetcher = mock(async (url: string) => {
        if (url.endsWith('/entries')) return Response.json({ data: [] })
        if (url.endsWith('/entries/builder-console')) return Response.json({})
        return Response.json(publication, { status })
      })
      await expect(submitEntry(template, '0.3.0', digest, 'https://catalog.example', 'admin-token', fetcher))
        .rejects.toThrow(status === 500 ? 'POST /catalog/publish failed (500)' : 'catalog publish response must contain')
      expect(fetcher).toHaveBeenCalledTimes(3)
    })
  }
})
