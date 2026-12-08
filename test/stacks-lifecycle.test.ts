/**
 * Stacks across the project lifecycle — `cli-spec.md` §6 (Stacks, Projects,
 * Lifecycle), §9; phase 44: the link network, `--stacks`, and what `delete`,
 * `move`, `clone`, `teardown` and `update` do with a stack.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BardolierError, type ErrorCode } from '../cli/src/errors.ts'
import { validate } from '../cli/src/schema.ts'
import { renderCompose } from '../cli/src/compose.ts'
import { renderDerived } from '../cli/src/stacks.ts'
import { collectStackList, runStackAdd, runStackDown, runStackLink, runStackUp } from '../cli/src/commands/stack.ts'
import { runServiceAdd } from '../cli/src/commands/service.ts'
import { runDelete } from '../cli/src/commands/delete.ts'
import { runDown } from '../cli/src/commands/down.ts'
import { runDownAll } from '../cli/src/commands/ssd.ts'
import { runMove } from '../cli/src/commands/move.ts'
import { runClone } from '../cli/src/commands/clone.ts'
import { runTeardown } from '../cli/src/commands/teardown.ts'
import { runUpdate } from '../cli/src/commands/update.ts'
import type { Context } from '../cli/src/context.ts'
import type { ComposeContainer, StackTarget } from '../cli/src/docker.ts'
import type { StackProblem } from '../cli/src/model/stack.ts'
import { makeContext, manifest, project, readManifest, sandboxes, stubDocker, tempDirs, type Sandbox, type StubDockerOptions } from './helpers.ts'

const sandbox = sandboxes()
const secondRoot = tempDirs('bardolier-root-b-')

const LINK = 'bardolier_demo-prod_link'
const MODEL = { services: { api: { image: 'nginx', ports: ['8080:80'] } } }
const running = (project: string, service = 'api'): ComposeContainer => ({ project, service, state: 'running', exitCode: null })

async function rejects(promise: Promise<unknown>, code: ErrorCode): Promise<BardolierError> {
  let caught: unknown
  await assert.rejects(promise, (error: unknown) => {
    caught = error
    return error instanceof BardolierError && error.code === code
  })
  return caught as BardolierError
}

function docker(extra: StubDockerOptions = {}) {
  return stubDocker({ stackConfig: () => ({ ok: true, model: MODEL }), stackStartsAs: (t: StackTarget) => [running(t.project)], ...extra })
}

/** `demo` hosting stack `name`, whose stored file declares `services`. */
async function withStack(ctx: Context, box: Sandbox, name = 'prod', services = ['api'], projectOptions: { services?: string } = {}) {
  if (!existsSync(box.path('demo'))) await project(ctx, 'demo', projectOptions)
  const raw = `services:\n${services.map((s) => `  ${s}: {image: nginx}`).join('\n')}\n`
  const file = box.writeFile(`src/${name}.yml`, raw)
  await runStackAdd(ctx, { project: 'demo', name, file, projectDir: undefined, envFile: undefined })
}

describe('the link network in generated files (phase 44)', () => {
  test('project compose is byte-identical unless a stack is linked; linked, dev joins it as external', () => {
    const m = manifest('demo')
    const plain = renderCompose({ manifest: m, catalogue: null })
    assert.equal(renderCompose({ manifest: { ...m, stacks: { prod: { ports: [] } } }, catalogue: null }), plain)
    const linked = renderCompose({ manifest: { ...m, stacks: { prod: { ports: [], linked: true } } }, catalogue: null })
    assert.match(linked, /networks:\n {6}- default\n {6}- bardolier_demo-prod_link\n/)
    assert.match(linked, /\nnetworks:\n {2}bardolier_demo-prod_link:\n {4}name: bardolier_demo-prod_link\n {4}external: true\n/)
  })

  test('derived.yml: each service keeps its own networks and joins the link; network_mode services are left alone', () => {
    const model = {
      services: {
        a: { image: 'x', networks: { default: null } },
        b: { image: 'x', networks: { inner: null } },
        c: { image: 'x' },
        d: { image: 'x', network_mode: 'service:a' },
      },
    }
    const input = { model, dir: '/r/demo/stacks/prod', ports: [], imageVolumes: new Map<string, string[]>() }
    const text = renderDerived({ ...input, link: 'L' }).text
    const block = (service: string) => text.split(`  "${service}":\n`)[1]?.split('\n  "')[0]?.split('\nnetworks:')[0] ?? ''
    assert.match(block('a'), /networks:\n {6}- "default"\n {6}- "L"/)
    assert.match(block('b'), /networks:\n {6}- "inner"\n {6}- "L"/)
    assert.match(block('c'), /networks:\n {6}- "default"\n {6}- "L"/)
    assert.doesNotMatch(block('d'), /networks/)
    assert.ok(text.endsWith('networks:\n  "L":\n    external: true\n    name: "L"\n'))
    assert.doesNotMatch(renderDerived({ ...input, link: null }).text, /networks/)
  })
})

describe('stack link (phase 44)', () => {
  test('records the link in project.yml and both files; up makes the network; --off undoes all of it', async () => {
    const box = sandbox()
    const stub = docker()
    const ctx = makeContext(box, stub)
    await withStack(ctx, box)
    const before = box.read('demo', 'docker-compose.yml')

    const on = await runStackLink(ctx, { project: 'demo', name: 'prod', off: false })
    assert.ok(validate('stack-link', on).valid, validate('stack-link', on).errors.join('\n'))
    assert.deepEqual(on, { project: 'demo', stack: 'prod', linked: true, network: LINK, changed: true })
    assert.equal(readManifest(box, 'demo').stacks?.['prod']?.linked, true)
    assert.match(box.read('demo', 'docker-compose.yml') ?? '', new RegExp(`- ${LINK}`))
    assert.equal((await runStackLink(ctx, { project: 'demo', name: 'prod', off: false })).changed, false)

    await runStackUp(ctx, { project: 'demo', name: 'prod' })
    assert.ok(stub.calls.some((c) => c.kind === 'ensureNetwork' && c.name === LINK && c.labels['bardolier.stack'] === 'demo/prod'))
    assert.match(box.read('demo', 'stacks', 'prod', 'derived.yml') ?? '', new RegExp(`- "${LINK}"`))
    assert.equal((await collectStackList(ctx, 'demo')).stacks[0]?.linked, true)

    await rejects(runStackLink(ctx, { project: 'demo', name: 'prod', off: true }), 'STACK_RUNNING')
    await runStackDown(ctx, { project: 'demo', name: 'prod' })
    assert.equal((await runStackLink(ctx, { project: 'demo', name: 'prod', off: true })).changed, true)
    assert.equal(readManifest(box, 'demo').stacks?.['prod']?.linked, undefined)
    assert.equal(box.read('demo', 'docker-compose.yml'), before)
    assert.ok(stub.calls.some((c) => c.kind === 'removeNetwork' && c.name === LINK))
  })

  test('is refused while the dev container runs', async () => {
    const box = sandbox()
    const ctx = makeContext(box, docker())
    await withStack(ctx, box)
    const live = makeContext(box, docker({ running: ['bardolier-demo'] }))
    await rejects(runStackLink(live, { project: 'demo', name: 'prod', off: false }), 'PROJECT_RUNNING')
  })

  test('a name the dev container already resolves is STACK_INVALID, naming both sides; service add refuses too', async () => {
    const box = sandbox()
    const ctx = makeContext(box, docker({ stackConfig: () => ({ ok: true, model: { services: {} } }) }))
    await withStack(ctx, box, 'one', ['api', 'dev', 'postgres'], { services: 'postgres' })
    const error = await rejects(runStackLink(ctx, { project: 'demo', name: 'one', off: false }), 'STACK_INVALID')
    const problems = error.details?.problems as StackProblem[]
    assert.deepEqual(problems.map((p) => p.service), ['dev', 'postgres'])
    assert.match(problems[1]?.problem ?? '', /attached service `postgres`/)

    await withStack(ctx, box, 'two', ['api', 'redis'])
    await runStackLink(ctx, { project: 'demo', name: 'two', off: false })
    await withStack(ctx, box, 'three', ['api'])
    const clash = await rejects(runStackLink(ctx, { project: 'demo', name: 'three', off: false }), 'STACK_INVALID')
    assert.match((clash.details?.problems as StackProblem[])[0]?.problem ?? '', /stack `two`/)

    await rejects(runServiceAdd(ctx, { project: 'demo', service: 'redis' }), 'STACK_INVALID')
  })
})

describe('--stacks on down and down-all (phase 44)', () => {
  test('down leaves stacks running unless --stacks; down-all refuses without it and stops them with it', async () => {
    const box = sandbox()
    const live = () => docker({ composeContainers: [running('bardolier_demo-prod')] })
    const ctx = makeContext(box, live())
    await withStack(ctx, box)

    const plain = await runDown(ctx, 'demo', { noHandoff: true })
    assert.deepEqual(plain.stopped_stacks, [])
    const both = await runDown(ctx, 'demo', { noHandoff: true, stacks: true })
    assert.ok(validate('down', both).valid, validate('down', both).errors.join('\n'))
    assert.deepEqual(both.stopped_stacks, ['demo/prod'])

    const all = makeContext(box, live())
    const error = await rejects(runDownAll(all), 'STACK_RUNNING')
    assert.deepEqual(error.details?.stacks, ['demo/prod'])
    const stopped = await runDownAll(all, { stacks: true })
    assert.ok(validate('down-all', stopped).valid, validate('down-all', stopped).errors.join('\n'))
    assert.deepEqual(stopped.stopped_stacks, ['demo/prod'])
    // Data kept: the stack folder is untouched.
    assert.ok(existsSync(box.path('demo', 'stacks', 'prod', 'compose.yml')))
  })
})

describe('delete (phase 44)', () => {
  test('only volumes/ counts as data; delete takes every stack out of Docker and releases its ports', async () => {
    const box = sandbox()
    const stub = docker({ networks: { [LINK]: { 'bardolier.stack': 'demo/prod' } } })
    const ctx = makeContext(box, stub)
    await withStack(ctx, box)
    await runStackLink(ctx, { project: 'demo', name: 'prod', off: false })

    writeFileSync(box.path('demo', 'stacks', 'prod', 'volumes', 'dump'), 'x')
    await rejects(runDelete(ctx, { name: 'demo', force: true, purge: false, json: true }), 'PROJECT_HAS_DATA')
    writeFileSync(box.path('demo', 'stacks', 'prod', 'volumes', 'dump'), '')
    await rejects(runDelete(ctx, { name: 'demo', force: true, purge: false, json: true }), 'PROJECT_HAS_DATA')

    const deleted = await runDelete(ctx, { name: 'demo', force: true, purge: true, json: true })
    assert.ok(deleted.released_ports.includes(8080))
    assert.ok(stub.calls.some((c) => c.kind === 'stackDown' && c.removeLocalImages && c.target.project === 'bardolier_demo-prod'))
    assert.ok(stub.calls.some((c) => c.kind === 'removeNetwork' && c.name === LINK))
    assert.equal(existsSync(box.path('demo')), false)
  })

  test('a stack holding nothing in volumes/ is not data', async () => {
    const box = sandbox()
    const ctx = makeContext(box, docker())
    await withStack(ctx, box)
    assert.equal((await runDelete(ctx, { name: 'demo', force: true, purge: false, json: true })).deleted, true)
  })
})

describe('move and clone (phase 44)', () => {
  function twoRootContext(box: Sandbox, other: string, extra: StubDockerOptions = {}) {
    box.writeConfig({ roots: [{ name: 'a', path: box.root }, { name: 'b', path: other }] })
    return makeContext(box, docker(extra), { env: { BARDOLIER_ROOT: '' } })
  }

  test('move refuses while a stack runs, and otherwise carries it with its ports unchanged', async () => {
    const box = sandbox()
    const other = secondRoot()
    await withStack(twoRootContext(box, other), box)
    const ports = readManifest(box, 'demo').stacks?.['prod']?.ports

    await rejects(runMove(twoRootContext(box, other, { composeContainers: [running('bardolier_demo-prod')] }), { name: 'demo', root: 'b' }), 'STACK_RUNNING')
    const moved = await runMove(twoRootContext(box, other), { name: 'demo', root: 'b' })
    assert.equal(moved.moved, true)
    assert.ok(existsSync(join(other, 'demo', 'stacks', 'prod', 'compose.yml')))
    assert.match(readFileSync(join(other, 'demo', 'project.yml'), 'utf8'), /host_port: 8080/)
    assert.deepEqual(ports?.map((p) => p.host_port), [8080])
  })

  test('a shape clone skips stacks; --with-content copies them with fresh ports and the link kept', async () => {
    const box = sandbox()
    const ctx = makeContext(box, docker())
    await withStack(ctx, box)
    await runStackLink(ctx, { project: 'demo', name: 'prod', off: false })

    const shape = await runClone(ctx, { source: 'demo', name: 'twin', withContent: false })
    assert.ok(validate('clone', shape).valid, validate('clone', shape).errors.join('\n'))
    assert.deepEqual(shape.stacks_skipped, ['prod'])
    assert.equal(readManifest(box, 'twin').stacks, undefined)

    await rejects(
      runClone(makeContext(box, docker({ composeContainers: [running('bardolier_demo-prod')] })), { source: 'demo', name: 'busy', withContent: true }),
      'STACK_RUNNING',
    )

    const full = await runClone(ctx, { source: 'demo', name: 'triplet', withContent: true })
    assert.deepEqual(full.stacks_skipped, [])
    const stack = readManifest(box, 'triplet').stacks?.['prod']
    assert.equal(stack?.linked, true)
    assert.notEqual(stack?.ports[0]?.host_port, 8080)
    assert.equal(box.read('triplet', 'stacks', 'prod', 'compose.yml'), box.read('demo', 'stacks', 'prod', 'compose.yml'))
    assert.match(box.read('triplet', 'docker-compose.yml') ?? '', /bardolier_triplet-prod_link/)
  })
})

describe('teardown and update (phase 44)', () => {
  test('teardown stops stacks, removes link networks, and with --images the images stacks built', async () => {
    const box = sandbox()
    const stub = docker({
      composeContainers: [running('bardolier_demo-prod')],
      networks: { [LINK]: { 'bardolier.stack': 'demo/prod' } },
      imageInfo: { 'bardolier_demo-prod-web': { labels: { 'com.docker.compose.project': 'bardolier_demo-prod' } }, nginx: {} },
    })
    const ctx = makeContext(box, stub)
    await withStack(ctx, box)
    const output = await runTeardown(ctx, { images: true, force: true, json: false }, [])
    assert.ok(validate('teardown', output).valid, validate('teardown', output).errors.join('\n'))
    assert.deepEqual(output.stopped_stacks, ['demo/prod'])
    assert.ok(stub.calls.some((c) => c.kind === 'removeNetwork' && c.name === LINK))
    assert.deepEqual(output.images_removed, ['bardolier_demo-prod-web'])
  })

  test('update pulls a stack\'s images as written and rebuilds its build: services from scratch', async () => {
    const box = sandbox()
    const model = { services: { db: { image: 'redis:7' }, web: { build: { context: 'app' } } } }
    const stub = docker({
      stackConfig: () => ({ ok: true, model }),
      imageInfo: { 'redis:7': { id: 'redis-old' }, 'bardolier_demo-prod-web': { id: 'web-old' } },
      stackImages: () => ['redis:7'],
      stackBuilds: () => ['bardolier_demo-prod-web'],
    })
    const ctx = makeContext(box, stub)
    await withStack(ctx, box, 'prod', ['db', 'web'])
    const result = await runUpdate(ctx)
    assert.ok(validate('update', result).valid, validate('update', result).errors.join('\n'))
    assert.deepEqual(result.stacks, [
      {
        project: 'demo',
        stack: 'prod',
        images: [
          { image: 'bardolier_demo-prod-web', changed: true },
          { image: 'redis:7', changed: true },
        ],
        skipped: null,
      },
    ])
    assert.ok(stub.calls.some((c) => c.kind === 'stackPull' && c.refresh))
    assert.ok(stub.calls.some((c) => c.kind === 'stackBuild' && c.pull && c.noCache))
    assert.ok(result.removed.includes('redis-old') && result.removed.includes('web-old'))
  })
})
