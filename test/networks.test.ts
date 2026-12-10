/**
 * Joined networks — `cli-spec.md` §4.2, §6 (Networks), §9, §10; phase 49.
 * Against stubs; `networks-done-check.sh` is the Docker leg.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'

import { BardolierError, type ErrorCode } from '../cli/src/errors.ts'
import { validate } from '../cli/src/schema.ts'
import { renderCompose } from '../cli/src/compose.ts'
import { envMd } from '../cli/src/scaffold.ts'
import { collectNetworkList, runNetworkJoin, type NetworkJoinRequest } from '../cli/src/commands/network.ts'
import { runUp } from '../cli/src/commands/up.ts'
import { runDown } from '../cli/src/commands/down.ts'
import { runDelete } from '../cli/src/commands/delete.ts'
import { runClone } from '../cli/src/commands/clone.ts'
import { runTeardown } from '../cli/src/commands/teardown.ts'
import { runNew } from '../cli/src/commands/new.ts'
import { devContainerName } from '../cli/src/naming.ts'
import type { Context } from '../cli/src/context.ts'
import { makeContext, manifest, project, readManifest, sandboxes, stubDocker, tempDirs, twoRoots } from './helpers.ts'

const sandbox = sandboxes()
const secondRoot = tempDirs('bardolier-root-b-')
const NET = 'shared-data'

async function rejects(promise: Promise<unknown>, code: ErrorCode): Promise<BardolierError> {
  let caught: unknown
  await assert.rejects(promise, (error: unknown) => {
    caught = error
    return error instanceof BardolierError && error.code === code
  })
  return caught as BardolierError
}

function join(ctx: Context, project: string, options: Partial<NetworkJoinRequest> = {}) {
  return runNetworkJoin(ctx, { project, network: NET, off: false, internal: false, subnet: undefined, aliases: [], ...options })
}

describe('compose render (§9)', () => {
  test('byte-identical for a project that joins nothing; map form with aliases and external declarations otherwise', () => {
    const m = manifest('demo')
    const plain = renderCompose({ manifest: m, catalogue: null })
    assert.equal(renderCompose({ manifest: { ...m, networks: {} }, catalogue: null }), plain)

    const joined = { ...m, networks: { [NET]: { internal: true as const, subnet: '10.250.1.0/24', aliases: ['dev-worker'] }, zeta: {} } }
    const text = renderCompose({ manifest: joined, catalogue: null })
    assert.equal(renderCompose({ manifest: joined, catalogue: null }), text, 'deterministic')
    assert.match(text, /\n {4}networks:\n {6}default: \{\}\n {6}shared-data:\n {8}aliases:\n {10}- dev-worker\n {6}zeta: \{\}\n/)
    assert.match(text, /\nnetworks:\n {2}shared-data:\n {4}name: shared-data\n {4}external: true\n {2}zeta:\n {4}name: zeta\n {4}external: true\n/)
  })

  test('a linked stack and a joined network render together, links first', () => {
    const m = manifest('demo', { stacks: { prod: { ports: [], linked: true } }, networks: { [NET]: {} } })
    const text = renderCompose({ manifest: m, catalogue: null })
    assert.match(text, /networks:\n {6}default: \{\}\n {6}bardolier_demo-prod_link: \{\}\n {6}shared-data: \{\}\n/)
  })
})

describe('network join / list (§6 Networks)', () => {
  test('records, replaces, is idempotent, and --off removes; the manifest and compose follow', async () => {
    const box = sandbox()
    const ctx = makeContext(box)
    await project(ctx, 'demo')

    const on = await join(ctx, 'demo', { internal: true, subnet: '10.250.1.0/24', aliases: ['dev-b', 'dev-a', 'dev-b'] })
    assert.ok(validate('network-join', on).valid, validate('network-join', on).errors.join('\n'))
    assert.equal(on.changed, true)
    assert.deepEqual(readManifest(box, 'demo').networks, { [NET]: { internal: true, subnet: '10.250.1.0/24', aliases: ['dev-a', 'dev-b'] } })
    assert.ok(validate('project', readManifest(box, 'demo')).valid)
    assert.match(box.read('demo', 'docker-compose.yml') ?? '', /name: shared-data\n {4}external: true/)

    assert.equal((await join(ctx, 'demo', { internal: true, subnet: '10.250.1.0/24', aliases: ['dev-a', 'dev-b'] })).changed, false)
    assert.equal((await join(ctx, 'demo')).changed, true, 'a different entry replaces')
    assert.deepEqual(readManifest(box, 'demo').networks, { [NET]: {} })

    const off = await join(ctx, 'demo', { off: true })
    assert.ok(validate('network-join', off).valid)
    assert.equal(off.changed, true)
    assert.equal(readManifest(box, 'demo').networks, undefined)
    assert.doesNotMatch(box.read('demo', 'docker-compose.yml') ?? '', /shared-data/)
    assert.equal((await join(ctx, 'demo', { off: true })).changed, false)
  })

  test('refused while the dev container runs, both ways', async () => {
    const box = sandbox()
    await project(makeContext(box), 'demo')
    const live = makeContext(box, stubDocker({ running: [devContainerName('demo')] }))
    await rejects(join(live, 'demo'), 'PROJECT_RUNNING')
    await join(makeContext(box), 'demo')
    await rejects(join(live, 'demo', { off: true }), 'PROJECT_RUNNING')
  })

  test('bardolier_ names, the project\'s own network and bad options are refused', async () => {
    const box = sandbox()
    const ctx = makeContext(box)
    await project(ctx, 'demo')
    for (const network of ['bardolier_demo-prod_link', 'bardolier-demo_default', 'default', 'host', '-x']) {
      await rejects(join(ctx, 'demo', { network }), 'INVALID_ARGUMENT')
    }
    await rejects(join(ctx, 'demo', { subnet: '10.250.1.5/24' }), 'INVALID_ARGUMENT')
    await rejects(join(ctx, 'demo', { aliases: ['Bad_Alias'] }), 'INVALID_ARGUMENT')
    await rejects(join(ctx, 'demo', { off: true, internal: true }), 'INVALID_ARGUMENT')
    assert.equal(readManifest(box, 'demo').networks, undefined)
  })

  test('an existing network with other options is refused now, and list shows it', async () => {
    const box = sandbox()
    const stub = stubDocker({ networks: { [NET]: {} }, networkInfo: { [NET]: { internal: false, subnets: ['172.20.0.0/16'] } } })
    const ctx = makeContext(box, stub)
    await project(ctx, 'demo')
    const error = await rejects(join(ctx, 'demo', { internal: true, subnet: '10.250.1.0/24' }), 'NETWORK_MISMATCH')
    assert.deepEqual((error.details as { differences: unknown }).differences, [
      { network: NET, option: 'internal', recorded: 'true', actual: 'false' },
      { network: NET, option: 'subnet', recorded: '10.250.1.0/24', actual: '172.20.0.0/16' },
    ])
    assert.equal(readManifest(box, 'demo').networks, undefined, 'nothing recorded')

    await join(ctx, 'demo')
    const list = await collectNetworkList(ctx, 'demo')
    assert.ok(validate('network-list', list).valid, validate('network-list', list).errors.join('\n'))
    assert.deepEqual(list.networks[0], { name: NET, internal: false, subnet: null, aliases: [], exists: true, matches: true, differences: [] })
  })

  test('aliases clash with another project\'s alias, `dev`, or a dev container name — offline roots included', async () => {
    const box = sandbox()
    const rootB = secondRoot()
    const ctx = twoRoots(box, rootB)
    await runNew(ctx, { name: 'alpha', archetype: 'web', services: undefined })
    await runNew(ctx, { name: 'beta', archetype: 'web', services: undefined, root: 'b' })
    await join(ctx, 'beta', { aliases: ['dev-beta'] })
    rmSync(rootB, { recursive: true, force: true }) // beta is known only from root b's index now

    const clash = await rejects(join(ctx, 'alpha', { aliases: ['dev-beta'] }), 'NETWORK_CLASH')
    assert.match(clash.message, /dev-beta.*`beta`/)
    await rejects(join(ctx, 'alpha', { aliases: ['dev'] }), 'NETWORK_CLASH')
    await rejects(join(ctx, 'alpha', { aliases: ['bardolier-beta'] }), 'NETWORK_CLASH')
    assert.equal((await join(ctx, 'alpha', { aliases: ['dev-alpha'] })).changed, true)
    assert.equal((await join(ctx, 'alpha', { network: 'other', aliases: ['dev-beta'] })).changed, true, 'another network is another namespace')
  })
})

describe('up, and what never removes a joined network', () => {
  test('up creates a missing network with exactly the recorded options, before compose up', async () => {
    const box = sandbox()
    const stub = stubDocker()
    const ctx = makeContext(box, stub)
    await project(ctx, 'demo')
    await join(ctx, 'demo', { internal: true, subnet: '10.250.99.0/24', aliases: ['dev-demo'] })
    await runUp(ctx, { name: 'demo', noShell: true })
    const kinds = stub.calls.map((c) => c.kind)
    assert.ok(kinds.indexOf('createNetwork') < kinds.indexOf('up'))
    assert.deepEqual(
      stub.calls.find((c) => c.kind === 'createNetwork'),
      { kind: 'createNetwork', name: NET, options: { internal: true, subnet: '10.250.99.0/24' } },
    )
  })

  test('up refuses a network that exists with other options; nothing starts', async () => {
    const box = sandbox()
    await project(makeContext(box), 'demo')
    await join(makeContext(box), 'demo', { internal: true })
    const stub = stubDocker({ networks: { [NET]: {} }, networkInfo: { [NET]: { internal: false, subnets: [] } } })
    const error = await rejects(runUp(makeContext(box, stub), { name: 'demo', noShell: true }), 'NETWORK_MISMATCH')
    assert.match(error.message, /shared-data/)
    assert.deepEqual(stub.calls, [])
  })

  test('down, delete and teardown leave the network alone', async () => {
    const box = sandbox()
    const stub = stubDocker({ networks: { [NET]: {} } })
    const ctx = makeContext(box, stub)
    await project(ctx, 'demo')
    await join(ctx, 'demo')
    await runDown(ctx, 'demo', { noHandoff: true })
    await runDelete(ctx, { name: 'demo', force: true, purge: true, json: true })
    await runTeardown(ctx, { images: false, force: true, json: false }, [])
    assert.ok(!stub.calls.some((c) => c.kind === 'removeNetwork'))
    assert.notEqual(await stub.inspectNetwork(NET), null)
  })
})

describe('clone and env.md', () => {
  test('clone keeps the entries, drops the aliases, and says so', async () => {
    const box = sandbox()
    const ctx = makeContext(box)
    await project(ctx, 'demo')
    await join(ctx, 'demo', { internal: true, aliases: ['dev-demo'] })
    const output = await runClone(ctx, { source: 'demo', name: 'copy', withContent: false })
    assert.ok(validate('clone', output).valid, validate('clone', output).errors.join('\n'))
    assert.deepEqual(output.aliases_dropped, [`${NET}/dev-demo`])
    assert.deepEqual(readManifest(box, 'copy').networks, { [NET]: { internal: true } })
  })

  test('env.md lists joined networks and adds the Services exception; unchanged without them', () => {
    const m = manifest('demo')
    const plain = envMd(m, [])
    assert.doesNotMatch(plain, /Joined networks/)
    const text = envMd({ ...m, networks: { [NET]: { internal: true, subnet: '10.250.1.0/24', aliases: ['dev-demo'] } } }, [])
    assert.match(text, /- Joined networks \(below\)/)
    assert.match(text, /## Joined networks/)
    assert.match(text, /\| `shared-data` \| yes \| `10\.250\.1\.0\/24` \| `dev-demo` \|/)
    assert.match(text, /`dev` is ambiguous/)
    assert.match(text, /host\.docker\.internal/)
    assert.match(text, /may be down/)
  })
})
