/**
 * The agent defaults `up` writes into `home/` — `cli-spec.md` §6, §9, phases 39 and 51.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ensureAgentDefaults, isUntouchedDefault } from '../cli/src/agent-settings.ts'
import { holdsData } from '../cli/src/layout.ts'
import { tempDirs } from './helpers.ts'

const tmp = tempDirs('bardolier-agent-settings-')
const settings = (home: string) => join(home, '.claude', 'settings.json')
const read = (home: string) => JSON.parse(readFileSync(settings(home), 'utf8'))
const ATTRIBUTION = { commit: '', pr: '' }
const SCRIPT = '/usr/local/share/bardolier/statusline.sh'
const STATUS_LINE = { type: 'command', command: `test -x ${SCRIPT} && exec ${SCRIPT}` }
const ATTRIBUTION_ONLY = JSON.stringify({ attribution: ATTRIBUTION }, null, 2) + '\n'

describe('agent defaults (phases 39, 51)', () => {
  test('a missing file is created with both keys, in list order, two-space indented', () => {
    const home = tmp()
    assert.equal(ensureAgentDefaults(home), true)
    const text = readFileSync(settings(home), 'utf8')
    assert.equal(text, JSON.stringify({ attribution: ATTRIBUTION, statusLine: STATUS_LINE }, null, 2) + '\n')
  })

  test('an attribution-only file from phase 39 gains statusLine', () => {
    const home = tmp()
    mkdirSync(join(home, '.claude'))
    writeFileSync(settings(home), ATTRIBUTION_ONLY)
    assert.equal(ensureAgentDefaults(home), true)
    assert.deepEqual(read(home), { attribution: ATTRIBUTION, statusLine: STATUS_LINE })
  })

  test('an existing statusLine is left byte-identical; only the missing key is added', () => {
    const home = tmp()
    mkdirSync(join(home, '.claude'))
    writeFileSync(settings(home), '{"statusLine":{"type":"command","command":"mine"}}')
    assert.equal(ensureAgentDefaults(home), true)
    assert.deepEqual(read(home).statusLine, { type: 'command', command: 'mine' })
    assert.deepEqual(read(home).attribution, ATTRIBUTION)
  })

  test('other keys are kept', () => {
    const home = tmp()
    mkdirSync(join(home, '.claude'))
    writeFileSync(settings(home), '{"model":"opus"}')
    assert.equal(ensureAgentDefaults(home), true)
    assert.deepEqual(read(home), { model: 'opus', attribution: ATTRIBUTION, statusLine: STATUS_LINE })
  })

  test('a file holding every key is left byte-identical, so a project can opt back in', () => {
    const home = tmp()
    mkdirSync(join(home, '.claude'))
    const text = '{"attribution":{"commit":"mine"},"statusLine":{"type":"command","command":"x"}}'
    writeFileSync(settings(home), text)
    assert.equal(ensureAgentDefaults(home), false)
    assert.equal(readFileSync(settings(home), 'utf8'), text)
  })

  for (const text of ['{oops', '[]', 'null', '"x"']) {
    test(`unreadable or non-object JSON is left alone: ${text}`, () => {
      const home = tmp()
      mkdirSync(join(home, '.claude'))
      writeFileSync(settings(home), text)
      assert.equal(ensureAgentDefaults(home), false)
      assert.equal(readFileSync(settings(home), 'utf8'), text)
    })
  }

  test('a second run writes nothing', () => {
    const home = tmp()
    ensureAgentDefaults(home)
    assert.equal(ensureAgentDefaults(home), false)
  })

  test('isUntouchedDefault accepts both defaults and nothing edited', () => {
    const home = tmp()
    ensureAgentDefaults(home)
    assert.equal(isUntouchedDefault(home, settings(home)), true)
    writeFileSync(settings(home), ATTRIBUTION_ONLY)
    assert.equal(isUntouchedDefault(home, settings(home)), true)
    writeFileSync(settings(home), JSON.stringify({ attribution: ATTRIBUTION, statusLine: { type: 'command', command: 'x' } }, null, 2) + '\n')
    assert.equal(isUntouchedDefault(home, settings(home)), false)
    writeFileSync(settings(home), JSON.stringify({ attribution: { commit: 'x', pr: '' } }, null, 2) + '\n')
    assert.equal(isUntouchedDefault(home, settings(home)), false)
  })

  test('the untouched default is not data for delete; an edited one is', () => {
    const dir = tmp()
    const home = join(dir, 'home')
    mkdirSync(join(dir, 'data'))
    ensureAgentDefaults(home)
    assert.equal(holdsData(dir), false)
    writeFileSync(settings(home), '{"attribution":{"commit":"x"}}')
    assert.equal(holdsData(dir), true)
  })
})
