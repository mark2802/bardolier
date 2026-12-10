/**
 * `bardolier update [--check]` (phase 41), and the two `status`/`up` fields it
 * feeds: `update_pending` and the self-installed agent copy.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BardolierError } from '../cli/src/errors.ts'
import { validate } from '../cli/src/schema.ts'
import { runUpdate, runUpdateCheck } from '../cli/src/commands/update.ts'
import { collectStatus } from '../cli/src/commands/status.ts'
import { runUp } from '../cli/src/commands/up.ts'
import { derivedImageTag } from '../cli/src/deps.ts'
import type { DockerCall, StubDocker } from './helpers.ts'
import { makeContext, manifest, sandboxes, stubDocker, STUB_CLAUDE_CODE } from './helpers.ts'

const sandbox = sandboxes()

const BUILT = { 'bardolier-web:latest': { id: 'web-old', labels: { 'bardolier.managed': '1', 'bardolier.claude_code': '2.1.247' } } }

function builds(docker: StubDocker): Extract<DockerCall, { kind: 'build' }>[] {
  return docker.calls.filter((call): call is Extract<DockerCall, { kind: 'build' }> => call.kind === 'build')
}

describe('update (cli-spec.md §6, Images; phase 41)', () => {
  test('rebuilds only the base images that exist, with --pull --no-cache and the current release', async () => {
    const box = sandbox()
    const docker = stubDocker({ imageInfo: BUILT })
    const result = await runUpdate(makeContext(box, docker))

    assert.ok(validate('update', result).valid, 'update output must match update.schema.json')
    assert.equal(result.claude_code_version, STUB_CLAUDE_CODE)
    assert.deepEqual(result.bases.map((b) => [b.image, b.status]), [
      ['bardolier-web', 'updated'],
    ])
    const [base, ...rest] = builds(docker)
    assert.equal(rest.length, 0)
    assert.equal(base?.request.tag, 'bardolier-web:latest')
    assert.equal(base?.request.pull, true)
    assert.equal(base?.request.noCache, true)
    assert.equal(base?.request.args.CLAUDE_CODE_VERSION, STUB_CLAUDE_CODE)
    assert.equal(base?.request.labels?.['bardolier.claude_code'], STUB_CLAUDE_CODE)
  })

  test('one derived build per distinct package set on a readable root, after the bases, never pulled', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha', { extra_packages: ['sox'] }))
    box.writeProject('beta', manifest('beta', { extra_packages: ['sox'] }))
    box.writeProject('gamma', manifest('gamma', { extra_packages: ['make', 'sox'] }))
    box.writeProject('plain', manifest('plain'))
    const docker = stubDocker({ imageInfo: BUILT })
    const result = await runUpdate(makeContext(box, docker))

    const sox = derivedImageTag('bardolier-web', ['sox'])
    const both = derivedImageTag('bardolier-web', ['make', 'sox'])
    assert.deepEqual(
      result.derived.map((d) => [d.tag, d.projects]),
      [
        [sox, ['alpha', 'beta']],
        [both, ['gamma']],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    )
    const tags = builds(docker).map((call) => call.request.tag)
    assert.equal(tags[0], 'bardolier-web:latest')
    assert.deepEqual(tags.slice(1).sort(), [sox, both].sort())
    for (const call of builds(docker).slice(1)) {
      assert.equal(call.request.noCache, true)
      assert.equal(call.request.pull, undefined, 'a derived image FROMs a local base; pulling it would ask a registry')
    }
  })

  test('a base never built here is not_built, and its projects\' packages wait', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha', { extra_packages: ['sox'] }))
    const docker = stubDocker()
    const result = await runUpdate(makeContext(box, docker))
    assert.deepEqual(result.bases.map((b) => [b.image, b.status]), [['bardolier-web', 'not_built']])
    assert.deepEqual(result.derived, [])
    assert.equal(builds(docker).length, 0)
  })

  test('re-pulls each attached service image by its catalogue tag, once', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha', { services: { postgres: { host_port: 5433 } } }))
    box.writeProject('beta', manifest('beta', { services: { postgres: { host_port: 5434 }, redis: { host_port: 6380 } } }))
    const docker = stubDocker({ imageInfo: { ...BUILT, 'postgres:17': { id: 'pg-old' } } })
    const result = await runUpdate(makeContext(box, docker))

    const pulls = docker.calls.filter((call) => call.kind === 'pull').map((call) => (call.kind === 'pull' ? call.ref : ''))
    assert.deepEqual(pulls, ['postgres:17', 'redis:7'])
    assert.deepEqual(result.services, [
      { image: 'postgres:17', changed: true },
      { image: 'redis:7', changed: false },
    ])
  })

  test('removes what it superseded, newest first; an image in use stays', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha', { extra_packages: ['sox'], services: { postgres: { host_port: 5433 } } }))
    const sox = derivedImageTag('bardolier-web', ['sox'])
    const docker = stubDocker({
      imageInfo: { ...BUILT, [sox]: { id: 'sox-old' }, 'postgres:17': { id: 'pg-old' } },
      dangling: ['older-managed'],
      imagesInUse: ['pg-old'],
    })
    const result = await runUpdate(makeContext(box, docker))

    const removed = docker.calls.filter((call) => call.kind === 'removeImageId').map((call) => (call.kind === 'removeImageId' ? call.id : ''))
    // The derived image before its parent base: Docker refuses a parent with a child.
    assert.ok(removed.indexOf('sox-old') < removed.indexOf('web-old'), `removal order: ${removed.join(', ')}`)
    assert.ok(removed.includes('older-managed'))
    assert.ok(!removed.includes('pg-old'), 'an image a container uses is kept')
    assert.deepEqual(result.removed, removed)
  })

  test('never removes a superseded image that still has a tag of its own', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha', { services: { postgres: { host_port: 5433 } } }))
    const docker = stubDocker({
      imageInfo: { ...BUILT, 'bardolier-web:pre-update': BUILT['bardolier-web:latest'], 'postgres:17': { id: 'pg-old' }, 'postgres:17.5': { id: 'pg-old' } },
    })
    const result = await runUpdate(makeContext(box, docker))

    assert.deepEqual(result.removed, [])
    assert.ok(!docker.calls.some((call) => call.kind === 'removeImageId'), 'a hand-made tag keeps its image')
  })

  test('an unreadable root is skipped and named, not guessed at from its index', async () => {
    const box = sandbox()
    box.writeConfig({ roots: [{ name: 'a', path: box.root }, { name: 'gone', path: join(box.home, 'unplugged') }] })
    box.writeProject('alpha', manifest('alpha'))
    const result = await runUpdate(makeContext(box, stubDocker({ imageInfo: BUILT }), { env: { BARDOLIER_ROOT: '' } }))
    assert.deepEqual(result.skipped_roots, [{ name: 'gone', path: join(box.home, 'unplugged') }])
  })

  test('names a self-installed agent copy, and never deletes it', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha'))
    const bin = box.path('alpha', 'home', '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    // A link into a versions directory that is not there still counts.
    symlinkSync(join(bin, '..', 'share', 'claude', 'versions', '2.1.332'), join(bin, 'claude'))
    const result = await runUpdate(makeContext(box, stubDocker({ imageInfo: BUILT })))
    assert.deepEqual(result.stale_agent_copies, [{ project: 'alpha', path: join(bin, 'claude') }])
  })

  test('the release lookup failing stops it before any build', async () => {
    const box = sandbox()
    const docker = stubDocker({ imageInfo: BUILT })
    const releases = {
      latestClaudeCode: async (): Promise<string> => {
        throw new BardolierError('RELEASE_LOOKUP_FAILED', 'offline')
      },
    }
    await assert.rejects(
      () => runUpdate(makeContext(box, docker, { releases })),
      (error: unknown) => error instanceof BardolierError && error.code === 'RELEASE_LOOKUP_FAILED',
    )
    assert.equal(docker.calls.length, 0)
  })

  test('Docker down is DOCKER_UNAVAILABLE', async () => {
    const box = sandbox()
    await assert.rejects(
      () => runUpdate(makeContext(box, stubDocker({ available: false }))),
      (error: unknown) => error instanceof BardolierError && error.code === 'DOCKER_UNAVAILABLE',
    )
  })
})

describe('update --check (phase 41)', () => {
  test('reports each base image\'s Claude Code and build time against the current release, changing nothing', async () => {
    const box = sandbox()
    const docker = stubDocker({ imageInfo: { 'bardolier-web:latest': { ...BUILT['bardolier-web:latest'], created: '2026-10-19T00:00:00Z' } } })
    const result = await runUpdateCheck(makeContext(box, docker))
    assert.ok(validate('update-check', result).valid)
    assert.equal(result.claude_code_latest, STUB_CLAUDE_CODE)
    assert.deepEqual(result.images[0], { image: 'bardolier-web', present: true, claude_code_version: '2.1.247', built: '2026-10-19T00:00:00Z' })
    assert.equal(result.images.length, 1)
    assert.equal(docker.calls.length, 0)
  })

  test('an unreachable release server is a null latest, not a failure', async () => {
    const box = sandbox()
    const releases = {
      latestClaudeCode: async (): Promise<string> => {
        throw new BardolierError('RELEASE_LOOKUP_FAILED', 'offline')
      },
    }
    const result = await runUpdateCheck(makeContext(box, stubDocker(), { releases }))
    assert.equal(result.claude_code_latest, null)
  })
})

describe('status and up report what update left pending (phase 41)', () => {
  test('update_pending: true only for a running container whose image its tag no longer names', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha'))
    box.writeProject('beta', manifest('beta'))
    box.writeProject('idle', manifest('idle'))
    const docker = stubDocker({
      running: ['bardolier-alpha', 'bardolier-beta'],
      imageInfo: { 'bardolier-web:latest': { id: 'web-new' } },
      containerImages: { 'bardolier-alpha': 'web-old', 'bardolier-beta': 'web-new' },
    })
    const status = await collectStatus(makeContext(box, docker))
    assert.ok(validate('status', status).valid)
    const pending = Object.fromEntries(status.projects.map((p) => [p.name, p.update_pending]))
    assert.deepEqual(pending, { alpha: true, beta: false, idle: false })
  })

  test('stale_agent_copy in status, and named by up', async () => {
    const box = sandbox()
    box.writeProject('alpha', manifest('alpha'))
    const docker = stubDocker({ startsAs: ['bardolier-alpha'] })
    const ctx = makeContext(box, docker)
    assert.equal((await collectStatus(ctx)).projects[0]?.stale_agent_copy, false)
    assert.equal((await runUp(ctx, { name: 'alpha', noShell: true })).stale_agent_copy, undefined)

    const bin = box.path('alpha', 'home', '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude'), '')
    assert.equal((await collectStatus(ctx)).projects[0]?.stale_agent_copy, true)
    const up = await runUp(ctx, { name: 'alpha', noShell: true })
    assert.equal(up.stale_agent_copy, join(bin, 'claude'))
    assert.ok(validate('up', up).valid)
  })
})
