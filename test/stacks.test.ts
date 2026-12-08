/**
 * Hosted compose stacks — `cli-spec.md` §6 (Stacks), §5, §9; phase 43.
 *
 * Compose itself is stubbed: `stackConfig` answers with the JSON model the
 * real `docker compose config --format json` prints for the same file (shapes
 * captured from Compose v2.39), so validation, allocation and the derived file
 * are tested against what bardolier will actually be given.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BardolierError, type ErrorCode } from '../cli/src/errors.ts'
import { validate } from '../cli/src/schema.ts'
import { renderCompose } from '../cli/src/compose.ts'
import { renderManifest } from '../cli/src/workspace.ts'
import { parseShortPort, renderDerived, stackState, unifiedDiff } from '../cli/src/stacks.ts'
import { collectStatus, renderStatus } from '../cli/src/commands/status.ts'
import { collectStackList, runStackAdd, runStackDown, runStackRemove, runStackUp, runStackUpdate } from '../cli/src/commands/stack.ts'
import { runDelete } from '../cli/src/commands/delete.ts'
import { runDownAll } from '../cli/src/commands/ssd.ts'
import { scanVolumes } from '../cli/src/volumes.ts'
import type { ComposeContainer, StackTarget } from '../cli/src/docker.ts'
import type { StackProblem } from '../cli/src/model/stack.ts'
import { makeContext, manifest, project, readManifest, sandboxes, stubConfirm, stubDocker, stubPorts, type Sandbox, type StubDockerOptions } from './helpers.ts'

const sandbox = sandboxes()

type Model = { services: Record<string, unknown>; volumes?: Record<string, unknown>; networks?: Record<string, unknown> }

/** A file on disk for `--file`, plus the model the stubbed Compose prints for it. */
function fixture(box: Sandbox, name: string, model: Model, raw = 'services: {}\n'): { file: string; model: Model } {
  return { file: box.writeFile(`src/${name}.yml`, raw), model }
}

function composeFor(model: Model, extra: StubDockerOptions = {}) {
  return stubDocker({ stackConfig: () => ({ ok: true, model }), ...extra })
}

async function rejects(promise: Promise<unknown>, code: ErrorCode): Promise<BardolierError> {
  let caught: unknown
  await assert.rejects(promise, (error: unknown) => {
    caught = error
    return error instanceof BardolierError && error.code === code
  })
  return caught as BardolierError
}

async function problems(box: Sandbox, model: Model, raw?: string): Promise<StackProblem[]> {
  const ctx = makeContext(box, composeFor(model))
  if (!existsSync(box.path('demo'))) await project(ctx, 'demo')
  const { file } = fixture(box, 'bad', model, raw)
  const error = await rejects(runStackAdd(ctx, { project: 'demo', name: 'bad', file, projectDir: undefined, envFile: undefined }), 'STACK_INVALID')
  return (error.details?.problems ?? []) as StackProblem[]
}

const web = (ports: unknown[], more: Record<string, unknown> = {}) => ({ services: { web: { image: 'nginx', ports, ...more } } })

describe('stack add validation (phase 43: one fixture per refusal)', () => {
  const refusals: [string, (box: Sandbox) => Model, RegExp, string?][] = [
    ['a port with no host side', () => web(['7000']), /no host side/],
    ['a port range', () => web(['8000-8001:8000-8001']), /a port range/],
    ['a variable in the published side', () => web(['${P}:80']), /a variable in the port/],
    ['a published port on a replicated service', () => web(['9000:9000'], { deploy: { replicas: 2 } }), /2 replicas/],
    ['network_mode: host', () => ({ services: { web: { image: 'nginx', network_mode: 'host' } } }), /network_mode: host/],
    ['an external network', () => ({ services: { web: { image: 'nginx' } }, networks: { outside: { external: true } } }), /network `outside` is external/],
    ['an external volume', () => ({ services: { web: { image: 'nginx' } }, volumes: { ext: { external: true } } }), /volume `ext` is external/],
    ['a non-local volume driver', () => ({ services: { web: { image: 'nginx' } }, volumes: { v: { driver: 'nfs' } } }), /driver `nfs`/],
    ['volume driver_opts', () => ({ services: { web: { image: 'nginx' } }, volumes: { v: { driver_opts: { type: 'none' } } } }), /driver_opts/],
    ['include:', () => ({ services: {} }), /include:/, 'include:\n  - other.yml\nservices: {}\n'],
    ['extends: file:', () => ({ services: { web: { image: 'nginx' } } }), /extends: file:/, 'services:\n  web:\n    extends: { file: other.yml, service: base }\n'],
    ['a bind outside the project (docker.sock)', () => ({ services: { web: { image: 'nginx', volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] } } }), /docker\.sock.*outside the project/],
    ['an env_file outside the project', () => ({ services: { web: { image: 'nginx', env_file: [{ path: '/etc/hosts', required: true }] } } }), /env_file .*outside/],
    ['a build context outside the project', () => ({ services: { web: { build: { context: '/tmp', dockerfile: 'Dockerfile' } } } }), /build context .*outside/],
    ['a secrets file outside the project', () => ({ services: { web: { image: 'nginx' } }, secrets: { key: { file: '/etc/passwd' } } } as Model), /secret `key` file .*outside/],
    ['a variable in a volume source', () => ({ services: { web: { image: 'nginx', volumes: [{ type: 'volume', source: '${HOME}/x', target: '/x' }] } } }), /depends on a variable/],
  ]

  for (const [name, model, expected, raw] of refusals) {
    test(`refuses ${name}`, async () => {
      const box = sandbox()
      const found = await problems(box, model(box), raw)
      assert.ok(found.some((p) => expected.test(`${p.problem}`)), JSON.stringify(found))
      assert.ok(found.every((p) => p.fix.length > 0))
      // Nothing was written: no stack folder, no manifest entry.
      assert.equal(existsSync(box.path('demo', 'stacks', 'bad')), false)
      assert.equal(readManifest(box, 'demo').stacks, undefined)
    })
  }

  test('lists every problem at once, each naming its service', async () => {
    const box = sandbox()
    const found = await problems(box, {
      services: { a: { image: 'x', ports: ['7000'] }, b: { image: 'x', network_mode: 'host' } },
      networks: { n: { external: true } },
    })
    assert.deepEqual(found.map((p) => p.service).sort(), ['a', 'b', null].sort())
  })

  test('Compose rejecting the file is STACK_INVALID with its own words', async () => {
    const box = sandbox()
    const ctx = makeContext(box, stubDocker({ stackConfig: () => ({ ok: false, message: 'services.web.image must be a string' }) }))
    await project(ctx, 'demo')
    const { file } = fixture(box, 'x', { services: {} })
    const error = await rejects(runStackAdd(ctx, { project: 'demo', name: 'x', file, projectDir: undefined, envFile: undefined }), 'STACK_INVALID')
    assert.match(error.message, /must be a string/)
  })

  test('a bad name, a duplicate and a missing file are refused before Compose is asked', async () => {
    const box = sandbox()
    const model = web(['8080:80'])
    const ctx = makeContext(box, composeFor(model))
    await project(ctx, 'demo')
    const { file } = fixture(box, 'ok', model)
    await rejects(runStackAdd(ctx, { project: 'demo', name: 'Prod-1', file, projectDir: undefined, envFile: undefined }), 'INVALID_ARGUMENT')
    await rejects(runStackAdd(ctx, { project: 'demo', name: 'prod', file: join(box.root, 'nope.yml'), projectDir: undefined, envFile: undefined }), 'INVALID_ARGUMENT')
    await rejects(runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: 'missing', envFile: undefined }), 'INVALID_ARGUMENT')
    await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined })
    await rejects(runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined }), 'STACK_EXISTS')
  })
})

describe('stack add (phase 43)', () => {
  test('copies the file verbatim, allocates from the owner\'s number, lists work/ reads', async () => {
    const box = sandbox()
    const raw = '# the owner\'s own bytes\nservices:\n  web: {image: nginx}\n'
    const work = box.path('demo', 'work', 'repo')
    const model: Model = {
      services: {
        web: {
          image: 'nginx',
          ports: ['127.0.0.1:8080:80', { target: 443, published: '8443', protocol: 'tcp' }],
          env_file: [{ path: join(work, '.env'), required: true }],
          volumes: [{ type: 'bind', source: join(work, 'static'), target: '/static' }],
        },
      },
    }
    // 8080 is squatted on the host, so the search moves up one.
    const ctx = makeContext(box, composeFor(model), { ports: stubPorts([8080]) })
    await project(ctx, 'demo')
    mkdirSync(work, { recursive: true })
    const { file } = fixture(box, 'prod', model, raw)
    const env = box.writeFile('src/prod.env', 'TOKEN=t\n')

    const output = await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: 'repo', envFile: env })
    assert.ok(validate('stack-add', output).valid, validate('stack-add', output).errors.join('\n'))
    assert.deepEqual(output.ports.map((p) => [p.service, p.container_port, p.host_port]), [['web', 80, 8081], ['web', 443, 8443]])
    assert.deepEqual(output.work_reads, [join(work, '.env'), join(work, 'static')].sort())
    assert.equal(output.compose_project, 'bardolier_demo-prod')

    assert.equal(box.read('demo', 'stacks', 'prod', 'compose.yml'), raw)
    assert.equal(box.read('demo', 'stacks', 'prod', 'stack.env'), 'TOKEN=t\n')
    assert.ok(existsSync(box.path('demo', 'stacks', 'prod', 'volumes')))
    const stack = readManifest(box, 'demo').stacks?.prod
    assert.equal(stack?.project_dir, 'repo')
    assert.equal(stack?.ports.length, 2)
    assert.ok(validate('project', readManifest(box, 'demo')).valid)
  })

  test('a stack port is taken for every later allocation, in any project', async () => {
    const box = sandbox()
    const model = web(['5432:5432'])
    const ctx = makeContext(box, composeFor(model))
    await project(ctx, 'demo')
    const { file } = fixture(box, 'db', model)
    await runStackAdd(ctx, { project: 'demo', name: 'db', file, projectDir: undefined, envFile: undefined })
    await project(ctx, 'other', { services: 'postgres' })
    assert.equal(readManifest(box, 'other').services?.postgres?.host_port, 5433)
  })
})

describe('stack update (phase 43: port retention)', () => {
  async function added(box: Sandbox, model: Model, docker = composeFor(model)) {
    const ctx = makeContext(box, docker)
    await project(ctx, 'demo')
    const { file } = fixture(box, 'v1', model, 'v1\n')
    await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined })
    return ctx
  }

  test('keeps every port still published, allocates new ones, releases dropped ones', async () => {
    const box = sandbox()
    await added(box, { services: { api: { image: 'x', ports: ['8080:8080', '9000:9000'] } } })
    const before = readManifest(box, 'demo').stacks?.prod?.ports
    assert.deepEqual(before?.map((p) => p.host_port), [8080, 9000])

    // 8080 squatted now: a KEPT port is never re-probed, a new one is.
    const next: Model = { services: { api: { image: 'x', ports: ['8080:8080', '9000:9001'] }, web: { image: 'y', ports: ['9000:80'] } } }
    const ctx = makeContext(box, composeFor(next), { ports: stubPorts([8080]) })
    const { file } = fixture(box, 'v2', next, 'v2\n')
    const output = await runStackUpdate(ctx, { project: 'demo', name: 'prod', file, envFile: undefined, force: true, json: true })
    assert.ok(validate('stack-update', output).valid, validate('stack-update', output).errors.join('\n'))

    const after = readManifest(box, 'demo').stacks?.prod?.ports ?? []
    assert.equal(after.find((p) => p.container_port === 8080)?.host_port, 8080)
    assert.deepEqual(output.released_ports, [9000])
    // The released 9000 is free again within the same call.
    assert.deepEqual(output.added_ports.map((p) => [p.service, p.container_port, p.host_port]), [['api', 9001, 9000], ['web', 80, 9001]])
    assert.equal(box.read('demo', 'stacks', 'prod', 'compose.yml'), 'v2\n')
    assert.match(output.diff, /^--- stacks\/prod\/compose\.yml\n\+\+\+ .*\n@@ -1,1 \+1,1 @@\n-v1\n\+v2\n$/)
  })

  test('confirms unless --force, refuses to guess under --json, and a "no" writes nothing', async () => {
    const box = sandbox()
    const model = web(['8080:80'])
    await added(box, model)
    const { file } = fixture(box, 'v2', model, 'v2\n')
    await rejects(runStackUpdate(makeContext(box, composeFor(model)), { project: 'demo', name: 'prod', file, envFile: undefined, force: false, json: true }), 'INVALID_ARGUMENT')
    const confirm = stubConfirm(false)
    const output = await runStackUpdate(makeContext(box, composeFor(model), { confirm }), { project: 'demo', name: 'prod', file, envFile: undefined, force: false, json: false })
    assert.equal(output.updated, false)
    assert.match(confirm.questions[0] ?? '', /-v1\n\+v2/)
    assert.equal(box.read('demo', 'stacks', 'prod', 'compose.yml'), 'v1\n')
  })

  test('is refused while the stack runs, and for a stack that does not exist', async () => {
    const box = sandbox()
    const model = web(['8080:80'])
    const running: ComposeContainer[] = [{ project: 'bardolier_demo-prod', service: 'web', state: 'running', exitCode: null }]
    await added(box, model)
    const { file } = fixture(box, 'v2', model)
    const ctx = makeContext(box, composeFor(model, { composeContainers: running }))
    await rejects(runStackUpdate(ctx, { project: 'demo', name: 'prod', file, envFile: undefined, force: true, json: true }), 'STACK_RUNNING')
    await rejects(runStackUpdate(ctx, { project: 'demo', name: 'nope', file, envFile: undefined, force: true, json: true }), 'STACK_NOT_FOUND')
  })
})

describe('derived.yml (phase 43: rendered from stubbed image inspection)', () => {
  const dir = '/r/demo/stacks/prod'
  const model = {
    services: {
      db: {
        image: 'postgres:17',
        container_name: 'fixed',
        volumes: [
          { type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' },
          { type: 'volume', target: '/scratch' },
          { type: 'bind', source: '/r/demo/work/x', target: '/x', read_only: true },
        ],
      },
      web: { build: { context: '/r/demo/work' }, ports: [{ target: 80, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }] },
    },
  }
  const ports = [{ service: 'web', container_port: 80, protocol: 'tcp' as const, host_port: 8081 }]
  const imageVolumes = new Map([['db', ['/var/lib/postgresql/data']], ['web', ['/cache/']]])

  test('resets names, overrides ports with the allocation (host_ip kept), binds every volume absolutely', () => {
    const derived = renderDerived({ model, dir, ports, imageVolumes })
    assert.equal(
      derived.text,
      [
        '# Generated by bardolier at every `stack up`. Never edited, never read back.',
        'services:',
        '  "db":',
        '    container_name: !reset null',
        '    ports: !override []',
        '    volumes:',
        '      - type: bind',
        `        source: "${dir}/volumes/pgdata"`,
        '        target: "/var/lib/postgresql/data"',
        '      - type: bind',
        `        source: "${dir}/volumes/_paths/db/scratch"`,
        '        target: "/scratch"',
        '  "web":',
        '    container_name: !reset null',
        '    ports: !override',
        '      - target: 80',
        '        published: "8081"',
        '        host_ip: "127.0.0.1"',
        '        protocol: tcp',
        '    volumes:',
        '      - type: bind',
        `        source: "${dir}/volumes/_paths/web/cache"`,
        '        target: "/cache/"',
        '',
      ].join('\n'),
    )
    // The owner's own bind is left to the owner's file; only bardolier's binds are created.
    assert.deepEqual(derived.binds, [`${dir}/volumes/_paths/db/scratch`, `${dir}/volumes/_paths/web/cache`, `${dir}/volumes/pgdata`])
    assert.deepEqual(derived.unallocated, [])
  })

  test('is byte-stable, and reports a port the manifest has no allocation for', () => {
    assert.equal(renderDerived({ model, dir, ports, imageVolumes }).text, renderDerived({ model, dir, ports, imageVolumes }).text)
    assert.equal(renderDerived({ model, dir, ports: [], imageVolumes }).unallocated.length, 1)
  })
})

describe('stack up / down / remove (phase 43)', () => {
  const model: Model = {
    services: {
      db: { image: 'redis:7', volumes: [{ type: 'volume', source: 'data', target: '/data' }] },
      web: { build: { context: 'app' }, ports: ['8080:80'] },
    },
  }
  const up = (target: StackTarget): ComposeContainer[] => [
    { project: target.project, service: 'db', state: 'running', exitCode: null },
    { project: target.project, service: 'web', state: 'running', exitCode: null },
  ]

  async function stack(box: Sandbox, extra: StubDockerOptions = {}) {
    const docker = composeFor(model, { stackStartsAs: up, imageInfo: { 'redis:7': { volumes: ['/data'] }, 'bardolier_demo-prod-web': { volumes: ['/cache'] } }, ...extra })
    const ctx = makeContext(box, docker)
    await project(ctx, 'demo')
    const { file } = fixture(box, 'prod', model, 'services:\n  db: {image: redis:7}\n  web: {build: .}\n')
    await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined })
    return { ctx, docker }
  }

  test('pulls, builds, checks ports, renders derived.yml, starts — in that order', async () => {
    const box = sandbox()
    const { ctx, docker } = await stack(box)
    const output = await runStackUp(ctx, { project: 'demo', name: 'prod' })
    assert.ok(validate('stack-up', output).valid, validate('stack-up', output).errors.join('\n'))
    assert.equal(output.state, 'running')
    assert.deepEqual(docker.calls.map((c) => c.kind), ['stackPull', 'stackBuild', 'stackUp'])
    const target = (docker.calls[2] as { target: StackTarget }).target
    assert.equal(target.project, 'bardolier_demo-prod')
    assert.equal(target.envFile, box.path('demo', 'stacks', 'prod', 'stack.env'))
    assert.deepEqual(target.files, [box.path('demo', 'stacks', 'prod', 'compose.yml'), box.path('demo', 'stacks', 'prod', 'derived.yml')])
    assert.match(box.read('demo', 'stacks', 'prod', 'derived.yml') ?? '', /_paths\/web\/cache/)
    assert.ok(existsSync(box.path('demo', 'stacks', 'prod', 'volumes', 'data')))

    // Idempotent: a running stack is a no-op success.
    const again = await runStackUp(ctx, { project: 'demo', name: 'prod' })
    assert.equal(again.already_running, true)
    assert.equal(docker.calls.length, 3)
  })

  test('a squatted port fails PORT_UNAVAILABLE before anything starts', async () => {
    const box = sandbox()
    const { docker } = await stack(box)
    const ctx = makeContext(box, docker, { ports: stubPorts([8080]) })
    await rejects(runStackUp(ctx, { project: 'demo', name: 'prod' }), 'PORT_UNAVAILABLE')
    assert.equal(docker.calls.some((c) => c.kind === 'stackUp'), false)
  })

  test('a service that does not come up is STACK_PARTIAL naming it', async () => {
    const box = sandbox()
    const { ctx } = await stack(box, {
      stackStartsAs: (target) => [
        { project: target.project, service: 'db', state: 'running', exitCode: null },
        { project: target.project, service: 'web', state: 'exited', exitCode: 1 },
      ],
    })
    const error = await rejects(runStackUp(ctx, { project: 'demo', name: 'prod' }), 'STACK_PARTIAL')
    assert.deepEqual(error.details?.failed_services, ['web'])
    const list = await collectStackList(ctx, 'demo')
    assert.ok(validate('stack-list', list).valid)
    assert.equal(list.stacks[0]?.state, 'partial')
  })

  test('down keeps data; remove releases ports, keeps volumes/ as an orphan, removes pulled images', async () => {
    const box = sandbox()
    const { ctx, docker } = await stack(box)
    await runStackUp(ctx, { project: 'demo', name: 'prod' })
    writeFileSync(box.path('demo', 'stacks', 'prod', 'volumes', 'data', 'dump.rdb'), 'x')

    const down = await runStackDown(ctx, { project: 'demo', name: 'prod' })
    assert.ok(validate('stack-down', down).valid)
    assert.equal(box.read('demo', 'stacks', 'prod', 'volumes', 'data', 'dump.rdb'), 'x')
    assert.equal((await runStackDown(ctx, { project: 'demo', name: 'prod' })).already_stopped, true)

    const removed = await runStackRemove(ctx, { project: 'demo', name: 'prod' })
    assert.ok(validate('stack-remove', removed).valid, validate('stack-remove', removed).errors.join('\n'))
    assert.deepEqual(removed.released_ports, [8080])
    assert.deepEqual(removed.removed_images, ['redis:7'])
    assert.ok(docker.calls.some((c) => c.kind === 'stackDown' && c.removeLocalImages))
    assert.equal(readManifest(box, 'demo').stacks, undefined)
    assert.equal(existsSync(box.path('demo', 'stacks', 'prod', 'compose.yml')), false)
    assert.equal(box.read('demo', 'stacks', 'prod', 'volumes', 'data', 'dump.rdb'), 'x')

    const scan = await scanVolumes(ctx)
    assert.ok(scan.orphans.some((o) => o.name === 'demo/stacks/prod' && o.kind === 'directory'))
    // The kept data is data: a plain delete refuses rather than destroying it.
    await rejects(runDelete(ctx, { name: 'demo', force: true, purge: false, json: true }), 'PROJECT_HAS_DATA')
  })
})

describe('until phase 44 (guards)', () => {
  test('delete refuses a project with stacks; down-all refuses while one runs', async () => {
    const box = sandbox()
    const model = web(['8080:80'])
    const ctx = makeContext(box, composeFor(model))
    await project(ctx, 'demo')
    const { file } = fixture(box, 'prod', model)
    await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined })
    await rejects(runDelete(ctx, { name: 'demo', force: true, purge: true, json: true }), 'PROJECT_HAS_STACKS')

    const docker = stubDocker({ running: ['bardolier_demo-prod-web-1'] })
    const labelled = { ...docker, runningContainers: async () => [{ names: ['bardolier_demo-prod-web-1'], image: 'x', state: 'running', labels: { 'com.docker.compose.project': 'bardolier_demo-prod' } }] }
    const error = await rejects(runDownAll(makeContext(box, labelled)), 'STACK_RUNNING')
    assert.deepEqual(error.details?.stacks, ['demo/prod'])
  })
})

describe('a project with no stacks (phase 43: byte-identical)', () => {
  test('its manifest, compose file and human status are unchanged, and status asks Docker nothing new', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const noComposeQuery = { ...docker, composeContainers: async () => assert.fail('status queried stack containers for a project with none') }
    const ctx = makeContext(box, noComposeQuery)
    await project(ctx, 'demo', { services: 'postgres' })
    const m = readManifest(box, 'demo')
    assert.equal(renderManifest({ ...m, stacks: {} }), renderManifest(m))
    assert.doesNotMatch(renderManifest(m), /stacks/)
    const cat = ctx.catalogue().catalogue
    assert.equal(renderCompose({ manifest: { ...m, stacks: { prod: { ports: [] } } }, catalogue: cat }), renderCompose({ manifest: m, catalogue: cat }))

    const status = await collectStatus(ctx)
    assert.deepEqual(status.projects[0]?.stacks, [])
    const { stacks: _, ...withoutStacks } = status.projects[0]!
    assert.deepEqual(renderStatus(status), renderStatus({ ...status, projects: [withoutStacks] }))
    assert.ok(validate('status', status).valid)
  })

  test('status reports a project\'s stacks with state and ports', async () => {
    const box = sandbox()
    const model = web(['8080:80'])
    const running: ComposeContainer[] = [{ project: 'bardolier_demo-prod', service: 'web', state: 'running', exitCode: null }]
    const ctx = makeContext(box, composeFor(model, { composeContainers: running }))
    await project(ctx, 'demo')
    const { file } = fixture(box, 'prod', model, 'services:\n  web: {image: nginx}\n')
    await runStackAdd(ctx, { project: 'demo', name: 'prod', file, projectDir: undefined, envFile: undefined })
    const status = await collectStatus(ctx)
    assert.deepEqual(status.projects[0]?.stacks, [{ name: 'prod', state: 'running', failed_services: [], ports: [{ service: 'web', container_port: 80, host_port: 8080 }] }])
    assert.ok(validate('status', status).valid, validate('status', status).errors.join('\n'))
  })
})

describe('stack helpers', () => {
  test('parseShortPort reads every short-syntax form', () => {
    assert.deepEqual(parseShortPort('80'), { host_ip: null, published: null, target: '80', protocol: 'tcp' })
    assert.deepEqual(parseShortPort('8080:80/udp'), { host_ip: null, published: '8080', target: '80', protocol: 'udp' })
    assert.deepEqual(parseShortPort('127.0.0.1:8080:80'), { host_ip: '127.0.0.1', published: '8080', target: '80', protocol: 'tcp' })
    assert.deepEqual(parseShortPort('127.0.0.1::80'), { host_ip: '127.0.0.1', published: null, target: '80', protocol: 'tcp' })
    assert.deepEqual(parseShortPort('[::1]:8080:80'), { host_ip: '::1', published: '8080', target: '80', protocol: 'tcp' })
  })

  test('stackState: one-shots that exited 0 count as up; nothing running is stopped', () => {
    const c = (service: string, state: string, exitCode: number | null = null): ComposeContainer => ({ project: 'p', service, state, exitCode })
    assert.equal(stackState(['a', 'b'], []).state, 'stopped')
    assert.equal(stackState(['a', 'b'], [c('a', 'running'), c('b', 'exited', 0)]).state, 'running')
    assert.deepEqual(stackState(['a', 'b'], [c('a', 'running'), c('b', 'exited', 1)]).failed_services, ['b'])
  })

  test('unifiedDiff is empty for equal texts and hunks a change with context', () => {
    assert.equal(unifiedDiff('a\n', 'a\n', 'x', 'y'), '')
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9', ''].join('\n')
    const after = before.replace('5', 'five')
    assert.equal(unifiedDiff(before, after, 'x', 'y'), '--- x\n+++ y\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n')
    assert.equal(unifiedDiff('', 'a\n', 'x', 'y'), '--- x\n+++ y\n@@ -0,0 +1,1 @@\n+a\n')
  })
})
