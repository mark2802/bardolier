/**
 * The base image: the archetype map, build args, the shared cache.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { BardolierError } from '../cli/src/errors.ts'
import { validate } from '../cli/src/schema.ts'
import { renderCompose } from '../cli/src/compose.ts'
import { seededFiles } from '../cli/src/scaffold.ts'
import { baseImages, IMAGE_CACHE, CONTAINER_HOME } from '../cli/src/images.ts'
import { runNew } from '../cli/src/commands/new.ts'
import { runUp } from '../cli/src/commands/up.ts'
import { runDelete } from '../cli/src/commands/delete.ts'
import { runBuild } from '../cli/src/commands/build.ts'
import { ARCHETYPES, ARCHETYPE_BASE_IMAGE, BASE_IMAGES } from '../cli/src/model/archetype.ts'
import { runVolumeRemove } from '../cli/src/commands/volumes.ts'
import { scanVolumes } from '../cli/src/volumes.ts'
import {
  catalogue,
  dockerfile,
  labels,
  makeContext,
  manifest,
  project,
  sandboxes,
  stubDocker,
  STUB_CLAUDE_CODE,
} from './helpers.ts'

const sandbox = sandboxes()

// ── build (§6 Images) ─────────────────────────────────────────────────────────
describe('build (cli-spec.md §6, Images)', () => {
  test('builds the web base with the host UID/GID as build args', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), 'web')

    assert.ok(validate('build', result).valid, 'build output must match build.schema.json')
    assert.equal(result.uid, 501)
    assert.equal(result.gid, 20)
    assert.deepEqual(result.images.map((i) => [i.image, i.status]), [['bardolier-web', 'built']])

    const call = docker.calls[0]
    assert.ok(call?.kind === 'build')
    assert.equal(call.request.tag, 'bardolier-web:latest')
    assert.deepEqual(call.request.args, { HOST_UID: '501', HOST_GID: '20', CLAUDE_CODE_VERSION: STUB_CLAUDE_CODE })
    assert.ok(call.request.dockerfile.endsWith(join('bardolier-web', 'Dockerfile')))
  })

  test('`library` shares the web base, per the §4.3 map', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), 'library')
    assert.deepEqual(result.images.map((i) => i.image), ['bardolier-web'])
    assert.deepEqual(result.images[0]?.archetypes, ['web', 'library'])
  })

  test('no argument builds every base image, in §4.3 order', async () => {
    const box = sandbox()
    const result = await runBuild(makeContext(box, stubDocker()), undefined)
    assert.deepEqual(
      result.images.map((i) => [i.image, i.status]),
      [['bardolier-web', 'built']],
    )
    for (const image of result.images) {
      if (image.status === 'unavailable') assert.ok(image.reason, `${image.image} was skipped without saying why`)
    }
  })

  test('an image with no Dockerfile behind it is described, not thrown away', () => {
    // The state `build` reports as `unavailable`: reachable through the images
    // root, which is what makes a deleted or not-yet-written Dockerfile an
    // explanation rather than a crash.
    const box = sandbox()
    for (const definition of baseImages(join(box.root, 'no-images'))) {
      assert.equal(definition.dockerfile, null)
    }
  })

  test('a dead daemon is DOCKER_UNAVAILABLE, and an unknown archetype is refused', async () => {
    const box = sandbox()
    await assert.rejects(
      () => runBuild(makeContext(box, stubDocker({ available: false })), 'web'),
      (error: unknown) => error instanceof BardolierError && error.code === 'DOCKER_UNAVAILABLE',
    )
    await assert.rejects(
      () => runBuild(makeContext(box, stubDocker()), 'toaster'),
      (error: unknown) => error instanceof BardolierError && error.code === 'INVALID_ARGUMENT',
    )
  })

  test('build works with the SSD unplugged — images live on the internal disk', async () => {
    const box = sandbox()
    const ctx = makeContext(box, stubDocker(), { env: { BARDOLIER_ROOT: join(box.root, 'unplugged') } })
    const result = await runBuild(ctx, 'web')
    assert.equal(result.images[0]?.status, 'built')
  })

  test('the base image the doctor looks for is the one build produces', () => {
    const web = baseImages().find((image) => image.image === 'bardolier-web')
    assert.ok(web?.dockerfile, 'the bardolier-web Dockerfile is missing from the install')
    const dockerfile = readFileSync(web.dockerfile, 'utf8')
    // The build args are the contract between build.ts and the Dockerfile.
    assert.ok(dockerfile.includes('ARG HOST_UID'))
    assert.ok(dockerfile.includes('ARG HOST_GID'))
    assert.ok(dockerfile.includes('WORKDIR /work'))
  })
})

// ── The §4.3 map, completed ───────────────────────────────────────────────────
describe('every archetype has a base image (cli-spec.md §4.3)', () => {
  test('each declared image is written, and each archetype resolves to one', () => {
    for (const definition of baseImages()) {
      assert.ok(definition.dockerfile, `${definition.image} is declared in §4.3 but has no Dockerfile`)
    }
    for (const archetype of ARCHETYPES) {
      const image = ARCHETYPE_BASE_IMAGE[archetype]
      assert.ok(BASE_IMAGES.includes(image), `${archetype} maps to an image that does not exist`)
    }
  })

  test('`build` with no argument reports nothing unavailable', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), undefined)

    assert.ok(validate('build', result).valid, 'build output must match build.schema.json')
    assert.deepEqual(result.images.map((image) => [image.image, image.status]), [['bardolier-web', 'built']])
    // Every build carries the host identity — the point of the command —
    // plus the Claude Code pin, defaulted to the current release.
    for (const call of docker.calls) {
      assert.ok(call.kind === 'build')
      assert.deepEqual(call.request.args, { HOST_UID: '501', HOST_GID: '20', CLAUDE_CODE_VERSION: STUB_CLAUDE_CODE })
    }
  })

})

// ── The build-arg contract every base image keeps ─────────────────────────────
describe('the base images keep the ownership contract (HOST_UID/HOST_GID)', () => {
  for (const image of BASE_IMAGES) {
    test(`${image} takes the host identity and works at /work as that user`, () => {
      const text = dockerfile(image)
      // These four are what `bardolier build` and `compose.ts` assume between them.
      assert.match(text, /ARG HOST_UID/, 'no HOST_UID build arg: files would come back root-owned')
      assert.match(text, /ARG HOST_GID/)
      assert.match(text, /USER \$\{HOST_UID\}:\$\{HOST_GID\}/, 'the image still runs as root')
      assert.match(text, /WORKDIR \/work/, 'the bind mount lands at /work (compose.ts WORKDIR)')
      // `-o` is what lets the container reuse macOS's uid 501 / gid 20 even
      // when the distro already owns them.
      assert.match(text, /groupadd -o/)
      assert.match(text, /useradd -o/)
    })
  }
})

// ── Claude Code defaults to the current release; `--claude-code-version` pins it ─
describe('`build --claude-code-version` (default: the current release, resolved; pin with an exact one)', () => {
  test('unset resolves the current release to X.Y.Z, so the cache misses exactly when it is new (phase 41)', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), undefined)
    assert.deepEqual(result.images.map((image) => image.claudeCodeVersion), [STUB_CLAUDE_CODE])
    for (const call of docker.calls) {
      assert.ok(call.kind === 'build')
      assert.deepEqual(call.request.args, { HOST_UID: '501', HOST_GID: '20', CLAUDE_CODE_VERSION: STUB_CLAUDE_CODE })
    }
  })

  test('`latest` named explicitly is resolved the same way', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), 'web', 'latest')
    assert.equal(result.images[0]?.claudeCodeVersion, STUB_CLAUDE_CODE)
  })

  test('every build is labelled as bardolier\'s, with the Claude Code it carries, and refreshes nothing', async () => {
    const box = sandbox()
    const docker = stubDocker()
    await runBuild(makeContext(box, docker), 'web')
    const call = docker.calls[0]
    assert.ok(call?.kind === 'build')
    assert.deepEqual(call.request.labels, { 'bardolier.managed': '1', 'bardolier.claude_code': STUB_CLAUDE_CODE })
    assert.equal(call.request.pull, undefined)
    assert.equal(call.request.noCache, undefined)
  })

  test('a release server that cannot be reached is RELEASE_LOOKUP_FAILED; an exact pin needs no lookup', async () => {
    const box = sandbox()
    const releases = {
      latestClaudeCode: async (): Promise<string> => {
        throw new BardolierError('RELEASE_LOOKUP_FAILED', 'offline')
      },
    }
    await assert.rejects(
      () => runBuild(makeContext(box, stubDocker(), { releases }), 'web'),
      (error: unknown) => error instanceof BardolierError && error.code === 'RELEASE_LOOKUP_FAILED',
    )
    const pinned = await runBuild(makeContext(box, stubDocker(), { releases }), 'web', '2.1.999')
    assert.equal(pinned.images[0]?.claudeCodeVersion, '2.1.999')
  })

  test('an exact `X.Y.Z` pins it instead, passed through to every image and the output', async () => {
    const box = sandbox()
    const docker = stubDocker()
    const result = await runBuild(makeContext(box, docker), undefined, '2.1.999')
    assert.deepEqual(result.images.map((image) => image.claudeCodeVersion), ['2.1.999'])
    for (const call of docker.calls) {
      assert.ok(call.kind === 'build')
      assert.equal(call.request.args.CLAUDE_CODE_VERSION, '2.1.999')
    }
  })

  test('rejects anything that is not `latest` or `X.Y.Z`', async () => {
    const box = sandbox()
    await assert.rejects(
      () => runBuild(makeContext(box, stubDocker()), undefined, 'v2.1.247'),
      (error: unknown) => error instanceof BardolierError && error.code === 'INVALID_ARGUMENT',
    )
  })
})

// ── The image and env.md agree ──────────────────────────────────────────────
describe('the image pins its toolchain, and env.md reads it (§10)', () => {
  test('every base image pins its toolchain version, so the same file builds the same image', () => {
    // A floating `latest` would make two builds of one Dockerfile differ —
    // the same determinism rule the compose file is held to (§9).
    assert.match(dockerfile('bardolier-web'), /ARG NODE_VERSION=\d/)
    assert.match(dockerfile('bardolier-web'), /ARG PLAYWRIGHT_VERSION=\d/)
    assert.match(dockerfile('bardolier-web'), /ARG COREPACK_VERSION=\d/)
    assert.match(dockerfile('bardolier-web'), /playwright install --with-deps chromium/)
  })

  test('the seeded env.md steers the agent the same way the image does (§10)', () => {
    const web = seededFiles(manifest('myweb', { work_folder: 'myweb' }), []).find((file) => file.name.endsWith('docs/env.md'))?.contents ?? ''
    assert.match(web, /^- Node\.js: \d+$/m, 'env.md reads the Node pin from the Dockerfile')
    assert.match(web, /^- Corepack: \d+\.\d+\.\d+$/m)
    assert.match(web, /trixie/)
    assert.match(web, /~\/\.local\/bin/)
  })
})

// ── The uv cache: shared, and on the internal disk ────────────────────────────
describe('the toolchain cache is shared, not per project (images.ts)', () => {
  const CACHE = 'bardolier-uv-cache'
  const MOUNT = '/cache/uv'

  test('the web image declares the cache, and its Dockerfile puts uv in it', () => {
    assert.deepEqual(IMAGE_CACHE, { 'bardolier-web': { volume: CACHE, mount: MOUNT } })
    const byImage = Object.fromEntries(baseImages().map((d) => [d.image, d.cache?.volume ?? null]))
    assert.deepEqual(byImage, { 'bardolier-web': CACHE })

    // The coupling that a wrong answer makes silent: a toolchain writing
    // somewhere the volume is not mounted still WORKS — it just re-downloads
    // every run, into a container layer, which is the thing this exists to stop.
    const text = dockerfile('bardolier-web')
    assert.match(text, new RegExp(`ENV UV_CACHE_DIR=${MOUNT}\\b`))
    assert.ok(!/UV_CACHE_DIR=\/work/.test(text), 'a per-project cache would sit on the SSD')
    // Docker seeds a new named volume from the image's directory, ownership
    // and all, and there is no sudo in there to fix a root-owned mount after.
    assert.match(text, new RegExp(`mkdir -p[^\\n]*${MOUNT}`))
    assert.match(text, /chown -R "\$\{HOST_UID\}:\$\{HOST_GID\}"[^\n]*\/cache/)
  })

  test('the compose file mounts it, and lets Compose neither create nor claim it', () => {
    const services = catalogue(sandbox())
    const web = renderCompose({ manifest: manifest('site'), catalogue: services })
    assert.match(web, new RegExp(`- ${CACHE}:${MOUNT}`))
    // `external: true` is the whole trick: a Compose-created volume carries the
    // FIRST project's compose labels, and every other project on that image
    // then warns about it on every `up`.
    assert.match(web, new RegExp(`${CACHE}:\\n\\s+name: ${CACHE}\\n\\s+external: true`))
    assert.ok(!web.includes('bardolier.project: site\n    bardolier.service'), 'the cache is no project’s volume')

    // Same manifest, same bytes (§9).
    assert.equal(web, renderCompose({ manifest: manifest('site'), catalogue: services }))
  })

  test('`up` creates the cache volume before Compose asks for it', async () => {
    const box = sandbox()
    const docker = stubDocker({ startsAs: ['bardolier-site'] })
    const ctx = makeContext(box, docker)
    await runNew(ctx, { name: 'site', archetype: 'web', services: undefined })
    await runUp(ctx, { name: 'site', noShell: true })

    const kinds = docker.calls.map((call) => call.kind)
    assert.deepEqual(kinds, ['ensureVolume', 'up'], 'an external volume must exist before `compose up` runs')
    const created = docker.calls.find((call) => call.kind === 'ensureVolume')
    assert.equal(created?.kind === 'ensureVolume' ? created.name : null, CACHE)
    // Labelled as the cache, and NOT as any project's: that label is what makes
    // the orphan scan treat it as shared rather than as `site`'s to reclaim.
    assert.deepEqual(created?.kind === 'ensureVolume' ? created.labels : null, { 'bardolier.role': 'cache' })
  })


  test('it is claimed while any project on the image exists, and reclaimable once none does', async () => {
    const box = sandbox()
    const docker = stubDocker({ volumes: [{ name: CACHE, labels: { 'bardolier.role': 'cache' }, size_bytes: 20971520 }] })
    const ctx = makeContext(box, docker)
    await runNew(ctx, { name: 'site', archetype: 'web', services: undefined })

    const held = await scanVolumes(ctx)
    assert.deepEqual(held.orphans, [], 'a cache a project still builds with is not disk to reclaim')
    assert.equal(held.claimedBy.get(CACHE), 'site')

    // The last project goes, and with it the only reason to keep it.
    await runDelete(ctx, { name: 'site', force: true, purge: false, json: true })
    const freed = await scanVolumes(ctx)
    assert.deepEqual(freed.orphans.map((orphan) => orphan.name), [CACHE])
    // No project made it, so none is named as its last — the schema allows that
    // and inventing one would be a lie about where the data came from.
    assert.equal(freed.orphans[0]?.last_project, null)
    assert.equal(freed.orphans[0]?.size_human, '20 MB')
  })

  test('`volumes rm` refuses it with the reason that fits a shared volume', async () => {
    const box = sandbox()
    const docker = stubDocker({ volumes: [{ name: CACHE, labels: { 'bardolier.role': 'cache' }, size_bytes: 1024 }] })
    const ctx = makeContext(box, docker)
    await runNew(ctx, { name: 'site', archetype: 'web', services: undefined })

    // Refused before Docker is asked, and with an instruction that fits: there
    // is no service to detach from a volume no service owns.
    await assert.rejects(
      () => runVolumeRemove(ctx, { name: CACHE, force: true, json: true }),
      (error: unknown) =>
        error instanceof BardolierError &&
        error.code === 'VOLUME_IN_USE' &&
        /shared toolchain cache/.test(error.message) &&
        !/service remove/.test(error.message),
    )
    assert.deepEqual(docker.calls, [], 'Docker was never asked to remove it')
  })

  test('`delete --purge` takes the project’s data and never touches the cache', async () => {
    const box = sandbox()
    const docker = stubDocker({ volumes: [{ name: CACHE, labels: { 'bardolier.role': 'cache' } }] })
    const ctx = makeContext(box, docker)
    await runNew(ctx, { name: 'site', archetype: 'web', services: 'postgres' })

    await runDelete(ctx, { name: 'site', force: true, purge: true, json: true })

    assert.equal(box.exists('site'), false, 'the data and the home went with the directory (phase 19)')
    assert.deepEqual(
      docker.calls.filter((call) => call.kind === 'removeVolume'),
      [],
      'the cache is shared by every project on the image; purging one must not take it',
    )
    assert.deepEqual(await docker.volumeNames(), [CACHE])
  })
})

// ── the agent is in the image (§4.3) ─────────────────────────────────────────
describe('Claude Code is part of every base image', () => {
  test('every base image installs it, pinned and verified', () => {
    for (const { image } of baseImages()) {
      const text = dockerfile(image)
      assert.match(text, /ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+/, `${image} must pin a version`)
      assert.match(text, /sha256sum -c -/, `${image} must verify the download`)
      assert.match(text, /claude --version/, `${image} must prove it runs at build time`)
    }
  })

  test('it is installed OUTSIDE $HOME, which is a per-project volume', () => {
    for (const { image } of baseImages()) {
      const text = dockerfile(image)
      // The whole reason for not using the installer's default location: a
      // 236MB binary under $HOME would be copied into every project's volume.
      assert.match(text, /-o \/usr\/local\/bin\/claude/, `${image} must install to a system path`)
      assert.ok(
        !/-o .*\$\{?HOME/.test(text),
        `${image} must not install the agent into the mounted home`,
      )
    }
  })

  test('every Dockerfile sets $HOME to the path compose mounts (CONTAINER_HOME)', () => {
    for (const { image } of baseImages()) {
      // One constant, two readers. A Dockerfile that disagreed would still
      // work and would silently lose the login on every `down`, which is
      // exactly the failure that is hard to notice and worth a test.
      assert.match(dockerfile(image), new RegExp(`ENV HOME=${CONTAINER_HOME}\\b`), `${image}`)
      // ssh expands `~` from the passwd entry rather than $HOME, so a fourth
      // reader has to agree: otherwise a key at $HOME/.ssh is invisible to it.
      assert.match(dockerfile(image), new RegExp(`usermod -d ${CONTAINER_HOME}\\b`), `${image}`)
    }
  })
})
