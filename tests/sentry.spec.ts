import { describe, expect, it, vi } from 'vitest'
import {
  admit, credentialResolver, fetchIssues, issueBody, issuesUrl, pollFailure, pollRound, projectsOf, resolveToken, sentryKind,
  type SentryConfig,
} from '../src/sources/sentry.ts'

const config = (overrides: Partial<SentryConfig> = {}): SentryConfig =>
  sentryKind.schema.parse({ organization: 'acme', project: 'web', ...overrides })

/** A resolver that answers from a plain record, standing in for the credentials service. */
const fromRecord = (record: Record<string, string | undefined>) => async (name: string) => record[name]

/** One Sentry Issue as the list endpoint returns it. */
const raw = (overrides: Record<string, unknown> = {}) => ({
  id: '1001', shortId: 'ACME-1', title: 'TypeError: x is undefined', level: 'error',
  count: '7', userCount: 4, firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-02T00:00:00Z',
  culprit: 'app/page.tsx in Home', permalink: 'https://sentry.io/x/1001/',
  metadata: { type: 'TypeError', value: 'x is undefined' }, ...overrides,
})

/** Feeds raw entries through the Source's own fetch so the schema is exercised, not bypassed. */
const parse = async (entries: unknown[], overrides: Partial<SentryConfig> = {}) => {
  const response = { ok: true, json: async () => entries, text: async () => '' } as unknown as Response
  return fetchIssues(config(overrides), 'web', 't', undefined, new AbortController().signal, async () => response)
}

/** One parsed Issue, for the helpers that take the normalized shape. */
const one = async (overrides: Record<string, unknown> = {}) => (await parse([raw(overrides)]))[0]!

describe('sentry source: configuration', () => {
  it('splits the project list, dropping blanks and repeats', () => {
    // A Source kind is registered once, so several projects can only be tracked through
    // this one field; the registry shows a second settings entry as an uninstalled orphan.
    expect(projectsOf({ project: 'core, queue ,, api,core' })).toEqual(['core', 'queue', 'api'])
    expect(projectsOf({ project: '' })).toEqual([])
    expect(projectsOf({ project: '   ' })).toEqual([])
    expect(projectsOf({ project: 'only' })).toEqual(['only'])
    // The schema must accept the commas the field now expects.
    expect(config({ project: 'a,b' }).project).toBe('a,b')
  })

  it('asks each project its own URL', () => {
    const first = new URL(issuesUrl(config(), 'core', undefined))
    const second = new URL(issuesUrl(config(), 'queue', undefined))
    expect(first.pathname).toBe('/api/0/projects/acme/core/issues/')
    expect(second.pathname).toBe('/api/0/projects/acme/queue/issues/')
  })

  it('stores the token variable name rather than a token', () => {
    // A token in settings would be persisted in the state database and shown in the
    // panel. The schema holds only the variable name; the resolver reads the value.
    const parsed = config()
    expect(parsed.tokenEnv).toBe('SENTRY_AUTH_TOKEN')
    expect(Object.keys(parsed)).not.toContain('token')
  })

  it('reads the token through the credential resolver, not the process environment', async () => {
    // DSH resolves credentials from its store first and the launch environment second,
    // and the environment layer is a snapshot taken at launch. A token saved to
    // .credentials.yaml therefore never appears in process.env, so reading env directly
    // would miss the normal way a user configures one.
    const resolved: string[] = []
    const token = await resolveToken(config(), async name => {
      resolved.push(name)
      return '  from-store  '
    })
    expect(token).toBe('from-store')
    expect(resolved).toEqual(['SENTRY_AUTH_TOKEN'])
  })

  it('falls back to the process environment only when the store has no value', async () => {
    process.env.SENTRY_RESOLVER_TEST = 'from-env'
    try {
      const resolver = credentialResolver(undefined)
      expect(await resolver('SENTRY_RESOLVER_TEST')).toBe('from-env')
      expect(await resolver('SENTRY_NOT_SET_ANYWHERE')).toBeUndefined()
    } finally {
      delete process.env.SENTRY_RESOLVER_TEST
    }
  })

  it('prefers the credential store over the environment when both answer', async () => {
    process.env.SENTRY_PRECEDENCE_TEST = 'from-env'
    try {
      const service = { resolve: async () => ({ value: 'from-store' }) }
      const resolver = credentialResolver(service)
      expect(await resolver('SENTRY_PRECEDENCE_TEST')).toBe('from-store')
      // An empty stored value counts as absent, so the environment applies again.
      const blank = credentialResolver({ resolve: async () => ({ value: '   ' }) })
      expect(await blank('SENTRY_PRECEDENCE_TEST')).toBe('from-env')
    } finally {
      delete process.env.SENTRY_PRECEDENCE_TEST
    }
  })

  it('refuses to poll without a token instead of reporting an empty result', async () => {
    // A missing token must look like an error. Returning no Issues would look like a
    // healthy project with nothing to report.
    await expect(resolveToken(config(), fromRecord({}))).rejects.toThrow(/SENTRY_AUTH_TOKEN/)
    await expect(resolveToken(config(), fromRecord({ SENTRY_AUTH_TOKEN: '   ' }))).rejects.toThrow(/SENTRY_AUTH_TOKEN/)
    // The error has to say where to put it, because this is the first thing an operator hits.
    await expect(resolveToken(config(), fromRecord({}))).rejects.toThrow(/credentials store/)
  })

  it('defaults to receiving nothing until an organization and project are set', () => {
    // The safe default is an inert Source: a half-configured one must not poll.
    const parsed = sentryKind.schema.parse({})
    expect(parsed.organization).toBe('')
    expect(parsed.project).toBe('')
    expect(parsed.pollSeconds).toBeGreaterThanOrEqual(60)
    expect(parsed.minUsers).toBeGreaterThan(1)
  })

  it('declares its own health entry and produces no Triggers', () => {
    // It mirrors into GitHub; the GitHub Source owns the Trigger. A `scope` or
    // `channel` here would mean this Source claims conversations it cannot answer.
    expect(sentryKind.health).toEqual(['sentry'])
    expect(sentryKind.scope).toBeUndefined()
    expect(sentryKind.channel).toBeUndefined()
    expect(sentryKind.policy).toBeUndefined()
  })
})

describe('sentry source: admission', () => {
  const base = config({ minUsers: 2, minEvents: 10 })

  it('admits an unhandled error that affects several users', async () => {
    expect(admit(await one(), base)).toBe(true)
  })

  it('admits a repeated back-end failure that affects only one user', async () => {
    // Verified against the real projects: a Worker failure that runs 1,251 times
    // reports userCount 1, and a user floor alone would reject it while admitting the
    // genuine transient next to it. Event count is what separates the two.
    const repeated = await one({ userCount: 1, count: '1251', title: 'Error: SCHEDULED_JOBS_FAILED:1' })
    expect(admit(repeated, base)).toBe(true)
  })

  it('rejects a one-off back-end failure as transient noise', async () => {
    const blip = await one({ userCount: 1, count: '1', title: 'Error: D1_ERROR: Network connection lost.' })
    expect(admit(blip, base)).toBe(false)
  })

  it('rejects an exception the application already handled', async () => {
    expect(admit(await one({ tags: [{ key: 'handled', value: 'true' }] }), base)).toBe(false)
  })

  it('rejects a single-user, single-event failure as below the noise floor', async () => {
    expect(admit(await one({ userCount: 1, count: '1' }), base)).toBe(false)
  })

  it('rejects titles matching an ignore pattern, and keeps going past an invalid one', async () => {
    const noise = config({ minUsers: 2, minEvents: 10, ignore: 'NetworkError\nFailed to fetch' })
    const real = config({ minUsers: 2, minEvents: 10, ignore: '[' })
    const network = await one({ userCount: 9, count: '99', metadata: { type: 'NetworkError', value: 'Failed to fetch' } })
    expect(admit(network, noise)).toBe(false)
    // An operator's typo in one pattern must not turn the whole Source off.
    const genuine = await one({ userCount: 9, count: '99', title: 'DatabaseError', metadata: { type: 'DatabaseError' } })
    expect(admit(genuine, real)).toBe(true)
  })
})

describe('sentry source: the request it makes', () => {
  it('asks only for unresolved, unhandled issues, bounded by the cursor', () => {
    const url = new URL(issuesUrl(config(), 'web', '2026-01-02T00:00:00Z'))
    // The filter belongs in the query so the same expression is visible in the panel.
    expect(url.searchParams.get('query')).toContain('is:unresolved')
    expect(url.searchParams.get('query')).toContain('!tags[handled]:true')
    expect(url.searchParams.get('query')).toContain('lastSeen:>2026-01-02T00:00:00Z')
    expect(url.pathname).toBe('/api/0/projects/acme/web/issues/')
  })

  it('omits the cursor on the first poll', () => {
    expect(new URL(issuesUrl(config(), 'web', undefined)).searchParams.get('query')).not.toContain('lastSeen')
  })

  it('reports an HTTP failure rather than returning no issues', async () => {
    const response = { ok: false, status: 403, text: async () => 'nope' } as unknown as Response
    await expect(fetchIssues(config(), 'web', 't', undefined, new AbortController().signal, async () => response))
      .rejects.toThrow(/403/)
  })

  it('sends the token as a bearer credential and never in the URL', async () => {
    const token = 'sntrys_DISTINCTIVE_VALUE'
    const url = issuesUrl(config(), 'web', undefined)
    // A secret in a query string ends up in access logs and proxy history.
    expect(url).not.toContain(token)
    const seen: Record<string, string> = {}
    const spy = (async (_url: string, init: RequestInit) => {
      Object.assign(seen, init.headers as Record<string, string>)
      return { ok: true, json: async () => [], text: async () => '' } as unknown as Response
    }) as unknown as typeof fetch
    await fetchIssues(config(), 'web', token, undefined, new AbortController().signal, spy)
    expect(seen['authorization']).toBe(`Bearer ${token}`)
  })

  it('skips entries it cannot read instead of failing the poll', async () => {
    // One malformed entry must not stop the Issues after it from being mirrored.
    const parsed = await parse([{ nonsense: true }, raw()])
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.id).toBe('1001')
  })
})

describe('sentry source: several projects at once', () => {
  /** A SourceContext over an in-memory state map, with GitHub and Sentry both stubbed. */
  function harness(answers: Record<string, unknown[]>, state = new Map<string, unknown>()) {
    const gh: string[] = []
    const ctx = {
      state: {
        get: (key: string) => state.get(key),
        set: (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value) },
      },
      commands: {
        repository: 'acme/widgets',
        withSignal: () => ({ gh: async (args: string[]) => { gh.push(args.join(' ')); return { number: gh.length } } }),
      },
    } as never
    const asked: string[] = []
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = new URL(String(input))
      urls.push(url.href)
      asked.push(url.pathname.split('/')[5]!)
      const body = answers[url.pathname.split('/')[5]!]
      // An unknown project stands in for an outage: the endpoint answers, badly.
      if (!body) return { ok: false, status: 500, text: async () => 'down' } as unknown as Response
      return { ok: true, json: async () => body, text: async () => '' } as unknown as Response
    })
    return { ctx, gh, asked, urls, state }
  }
  const token = fromRecord({ SENTRY_AUTH_TOKEN: 't' })
  const signal = () => new AbortController().signal
  const issue = (id: string, lastSeen: string, title = `Error ${id}`) => raw({ id, lastSeen, title, userCount: 9, count: '50' })

  it('polls every configured project in one round, each through its own URL', async () => {
    const { ctx, gh, asked, urls } = harness({
      core: [issue('1', '2026-01-01T00:00:00Z')],
      queue: [issue('2', '2026-01-01T00:00:00Z')],
    })
    await pollRound(ctx, config({ project: 'core,queue' }), token, signal())
    expect(asked).toEqual(['core', 'queue'])
    expect(urls.map(href => new URL(href).pathname)).toEqual([
      '/api/0/projects/acme/core/issues/',
      '/api/0/projects/acme/queue/issues/',
    ])
    expect(gh).toHaveLength(2)
    vi.unstubAllGlobals()
  })

  it('keeps a read position per project rather than one shared cursor', async () => {
    // A shared cursor lets a busy project advance past a quiet project's backlog, which
    // is how the queue project's older Issues were lost before this.
    const { ctx, state } = harness({
      core: [issue('1', '2026-01-05T00:00:00Z')],
      queue: [issue('2', '2026-01-02T00:00:00Z')],
    })
    await pollRound(ctx, config({ project: 'core,queue' }), token, signal())
    expect(state.get('sentry-cursor:core')).toBe('2026-01-05T00:00:00Z')
    expect(state.get('sentry-cursor:queue')).toBe('2026-01-02T00:00:00Z')
    vi.unstubAllGlobals()
  })

  it('reads each project back from its own position on the next round', async () => {
    // The write side alone does not prove this: only a second round shows that the read
    // uses the project's own position. A shared cursor would let the busier project's
    // position hide the other's backlog.
    const { ctx, urls } = harness({
      core: [issue('1', '2026-01-05T00:00:00Z')],
      queue: [issue('2', '2026-01-02T00:00:00Z')],
    })
    const round = () => pollRound(ctx, config({ project: 'core,queue' }), token, signal())
    await round()
    urls.length = 0
    await round()
    const query = (project: string) => new URL(urls.find(href => href.includes(`/${project}/issues/`))!).searchParams.get('query')!
    expect(query('core')).toContain('lastSeen:>2026-01-05T00:00:00Z')
    expect(query('queue')).toContain('lastSeen:>2026-01-02T00:00:00Z')
    vi.unstubAllGlobals()
  })

  it('seeds a project from the single-project cursor written before the list existed', async () => {
    const state = new Map<string, unknown>([['sentry-cursor', '2026-01-03T00:00:00Z']])
    const { ctx, urls } = harness({ core: [] }, state)
    await pollRound(ctx, config({ project: 'core' }), token, signal())
    // Without the fallback an upgrade would re-read the project from the beginning.
    expect(new URL(urls[0]!).searchParams.get('query')).toContain('lastSeen:>2026-01-03T00:00:00Z')
    vi.unstubAllGlobals()
  })

  it('mirrors the other projects when one of them fails, and still reports the failure', async () => {
    const { ctx, gh } = harness({ core: [issue('1', '2026-01-01T00:00:00Z')] })
    // `queue` is absent from the answers, so its endpoint answers 500.
    await expect(pollRound(ctx, config({ project: 'core,queue' }), token, signal())).rejects.toThrow(/queue/)
    expect(gh).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('defers the Issues a capped round did not reach instead of skipping them', async () => {
    // Oldest first, and the cursor moves only to the newest Issue actually handled: the
    // deferred one stays above it, so the next round reads it rather than losing it.
    const { ctx, gh, state } = harness({
      core: [issue('new', '2026-01-03T00:00:00Z'), issue('old', '2026-01-01T00:00:00Z')],
    })
    await pollRound(ctx, config({ project: 'core', maxPerPoll: 1 }), token, signal())
    expect(gh).toHaveLength(1)
    // The oldest was handled, so the cursor sits at it and the newer one is still ahead.
    expect(state.get('sentry-cursor:core')).toBe('2026-01-01T00:00:00Z')
    expect(state.get('sentry-mirrored:old')).toMatchObject({ number: 1 })
    expect(state.get('sentry-mirrored:new')).toBeUndefined()
    vi.unstubAllGlobals()
  })
})

describe('sentry source: the Issue it opens', () => {
  it('carries the reproduction facts and the Sentry link, with no secrets', async () => {
    const body = issueBody(await one())
    expect(body).toContain('ACME-1')
    expect(body).toContain('TypeError')
    expect(body).toContain('https://sentry.io/x/1001/')
    expect(body).toContain('| users | 4 |')
    // The token must never reach GitHub through the body.
    expect(body).not.toMatch(/Bearer|authorization/i)
  })

  it('says the stack trace is authoritative on Sentry rather than implying the body is complete', async () => {
    expect(issueBody(await one())).toMatch(/stack trace and breadcrumbs are on/)
  })
})

describe('sentry source: health', () => {
  it('stays quiet through a single failed poll and reports after the threshold', () => {
    expect(pollFailure(1, 3, new Error('boom'))).toBeUndefined()
    expect(pollFailure(2, 3, new Error('boom'))).toBeUndefined()
    expect(pollFailure(3, 3, new Error('boom'))).toMatchObject({ state: 'error' })
    expect(pollFailure(3, 3, new Error('boom'))!.detail).toContain('boom')
  })
})

describe('sentry source: plugin entry', () => {
  it('injects the orchestrator, registers the kind, and reports source-off while unconfigured', async () => {
    const { inject, apply, name } = await import('../src/sources/sentry.ts')
    expect(inject).toEqual(['orchestrator'])
    expect(name).toBe('dsh-superagent-sentry')

    const register = vi.fn(() => () => {})
    const report = vi.fn()
    const orchestrator = {
      sources: { register },
      // `sourceContext` reaches the host through `orchestrator.context`.
      context: () => ({ report, ready: Promise.resolve(), configured: () => false, config: () => undefined }),
    }
    const effect = vi.fn((run: () => unknown) => { run(); return () => {} })
    // The credentials service is looked up by name, so a composition without one must
    // still load: `get` returning undefined is the normal case for a bare profile.
    const get = vi.fn(() => undefined)
    apply({ orchestrator, effect, get } as never)
    expect(register).toHaveBeenCalledWith(sentryKind)
    expect(get).toHaveBeenCalledWith('credentials')

    // The polling loop must report why it is idle rather than looking healthy.
    await vi.waitFor(() => expect(report).toHaveBeenCalled())
    expect(report.mock.calls[0]![0]).toBe('sentry')
    expect(report.mock.calls[0]![1]).toMatchObject({ state: 'paused' })
  })

  it('keeps the schema strict so a typo is refused rather than silently ignored', () => {
    expect(() => sentryKind.schema.parse({ organizaton: 'typo' })).toThrow()
  })
})
