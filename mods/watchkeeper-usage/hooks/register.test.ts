import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const T0 = Date.parse('2026-11-30T00:00:00.000Z')
const MINUTE = 60 * 1000
const WEEK_RESETS = '2026-11-30T02:00:00.000Z'
const WEEK_RESETS_S = Date.parse(WEEK_RESETS) / 1000
const FIVE_RESETS = '2026-11-30T03:00:00.000Z'
const FIVE_RESETS_S = Date.parse(FIVE_RESETS) / 1000
const FILE = '/home/user/.wk/steward/meter.json'
const CONTEXT = { window: 200000 }
const WEEK = { kind: 'seven_day', percentUsed: 68, resetsAt: WEEK_RESETS }
const FIVE = { kind: 'five_hour', percentUsed: 12.5, resetsAt: FIVE_RESETS }

type Write = { path: string; text: string }

type World = {
  env?: Readonly<Record<string, string>>
  stored?: Readonly<Record<string, string>>
  isDiskBroken?: boolean
}

// What stands for the engine beneath the plugin: the event's own answer, the
// environment, a clock that moves only when the test moves it, and a disk.
function world(on: On, { env = { HOME: '/home/user' }, stored = {}, isDiskBroken = false }: World = {}) {
  const writes: Write[] = []
  const logs: string[] = []
  const disk = new Map<string, string>(Object.entries(stored))

  on('session.measure', (_, e) => ({ changed: e.changed }))
  mock.env(on, env)

  const clock = mock.clock(on, { now: T0 })

  on('fs.read', (_, e) => {
    const text = disk.get(e.path)

    if (text === undefined) throw new Error('no such file')

    return { value: text }
  })
  on('fs.write', (_, e) => {
    if (isDiskBroken) throw new Error('the disk is full')

    writes.push({ path: e.path, text: e.text })
    disk.set(e.path, e.text)

    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    logs.push(e.text)

    return { value: undefined }
  })

  return { writes, logs, clock }
}

test('a reading is stored in the shape Watchkeeper reads', async ($, on) => {
  const { writes } = world(on)

  const result = await $.session.measure({
    context: CONTEXT,
    rateLimits: [FIVE, WEEK],
    changed: ['rateLimits'],
  })

  expect(result).toEqual({ changed: ['rateLimits'] })
  expect(writes.length).toBe(1)
  expect(writes[0]?.path).toBe(FILE)
  expect(JSON.parse(writes[0]?.text ?? 'null')).toEqual({
    fetchedAt: '2026-11-30T00:00:00.000Z',
    utilization: 0.68,
    resetsAt: WEEK_RESETS_S,
    status: null,
    fiveHour: { utilization: 0.125, resetsAt: FIVE_RESETS_S },
    windows: {
      five_hour: {
        utilization: 0.125,
        resetsAt: FIVE_RESETS_S,
        status: null,
        at: '2026-11-30T00:00:00.000Z',
      },
      seven_day: {
        utilization: 0.68,
        resetsAt: WEEK_RESETS_S,
        status: null,
        at: '2026-11-30T00:00:00.000Z',
      },
    },
    source: 'session',
  })
})

test('no figures, nothing is written', async ($, on) => {
  const { writes } = world(on)

  await $.session.measure({ context: CONTEXT, rateLimits: [], changed: ['context'] })
  await $.session.measure({
    context: CONTEXT,
    rateLimits: [
      { kind: 'seven_day', percentUsed: Number.NaN },
      { kind: 'five_hour', percentUsed: -1 },
      { kind: 'spend_limit', percentUsed: 40 },
    ],
    changed: ['rateLimits'],
  })

  expect(writes.length).toBe(0)
})

test('with no change the time is renewed at most every five minutes', async ($, on) => {
  const { writes, clock } = world(on)
  const measure = (changed: ('context' | 'rateLimits')[]) =>
    $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed })

  await measure(['rateLimits'])
  expect(writes.length).toBe(1)

  await clock.advance(MINUTE)
  await measure(['context'])
  expect(writes.length).toBe(1)

  await clock.advance(4 * MINUTE)
  await measure(['context'])
  expect(writes.length).toBe(2)
  expect(JSON.parse(writes[1]?.text ?? 'null').fetchedAt).toBe('2026-11-30T00:05:00.000Z')

  await clock.advance(MINUTE)
  await measure(['context', 'rateLimits'])
  expect(writes.length).toBe(3)
  expect(JSON.parse(writes[2]?.text ?? 'null').fetchedAt).toBe('2026-11-30T00:06:00.000Z')
})

test('the weekly figure is the plain seven-day window only', async ($, on) => {
  const { writes } = world(on)

  await $.session.measure({
    context: CONTEXT,
    rateLimits: [
      { kind: 'seven_day', percentUsed: 40, resetsAt: WEEK_RESETS },
      { kind: 'seven_day_opus', percentUsed: 71.5, resetsAt: FIVE_RESETS },
    ],
    changed: ['rateLimits'],
  })
  await $.session.measure({
    context: CONTEXT,
    rateLimits: [
      { kind: 'seven_day_opus', percentUsed: 50, resetsAt: FIVE_RESETS },
      { kind: 'seven_day', percentUsed: 50, resetsAt: WEEK_RESETS },
    ],
    changed: ['rateLimits'],
  })

  const first = JSON.parse(writes[0]?.text ?? 'null')
  const second = JSON.parse(writes[1]?.text ?? 'null')

  expect(first.utilization).toBe(0.4)
  expect(first.resetsAt).toBe(WEEK_RESETS_S)
  expect(first.windows.seven_day_opus.utilization).toBe(0.715)
  expect(first.fiveHour).toBe(null)
  expect(second.utilization).toBe(0.5)
  expect(second.resetsAt).toBe(WEEK_RESETS_S)
})

test('a window stored earlier stays until its reset, and one read now replaces it', async ($, on) => {
  const stored = JSON.stringify({
    fetchedAt: '2026-11-23T18:57:58.991Z',
    utilization: 0.09,
    resetsAt: WEEK_RESETS_S,
    status: null,
    fiveHour: null,
    windows: {
      seven_day: { utilization: 0.09, resetsAt: WEEK_RESETS_S, status: 'allowed' },
      seven_day_fable: { utilization: 0.3, resetsAt: WEEK_RESETS_S, status: null },
      five_hour: { utilization: 0.9, resetsAt: T0 / 1000 - 60, status: null },
      ended: { utilization: 0.5, resetsAt: null, status: null },
    },
    source: 'statusline',
  })
  const { writes } = world(on, { stored: { [FILE]: stored } })

  await $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed: ['rateLimits'] })

  const reading = JSON.parse(writes[0]?.text ?? 'null')

  expect(reading.utilization).toBe(0.68)
  expect(reading.source).toBe('session')
  expect(reading.fiveHour).toBe(null)
  expect(Object.keys(reading.windows).sort()).toEqual(['seven_day', 'seven_day_fable'])
  expect(reading.windows.seven_day).toEqual({
    utilization: 0.68,
    resetsAt: WEEK_RESETS_S,
    status: 'allowed',
    at: '2026-11-30T00:00:00.000Z',
  })
  expect(reading.windows.seven_day_fable).toEqual({
    utilization: 0.3,
    resetsAt: WEEK_RESETS_S,
    status: null,
  })
})

test('a stored file that is not JSON is replaced, not trusted', async ($, on) => {
  const { writes } = world(on, { stored: { [FILE]: '{"windows": [1, 2' } })

  await $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed: ['rateLimits'] })

  expect(Object.keys(JSON.parse(writes[0]?.text ?? 'null').windows)).toEqual(['seven_day'])
})

for (const [name, env, file] of [
  ['the file named by WK_METER', { HOME: '/home/user', WK_HOME: '/w', WK_STEWARD_DIR: '/s', WK_METER: '/m/x.json' }, '/m/x.json'],
  ['the folder named by WK_STEWARD_DIR', { HOME: '/home/user', WK_HOME: '/w', WK_STEWARD_DIR: '/s' }, '/s/meter.json'],
  ["Watchkeeper's home named by WK_HOME", { HOME: '/home/user', WK_HOME: '/w' }, '/w/steward/meter.json'],
  // USERPROFILE is what Windows sets; where both names exist it wins, as in Node's os.homedir().
  ['the home folder named by USERPROFILE', { HOME: '/home/user', USERPROFILE: '/profiles/u' }, '/profiles/u/.wk/steward/meter.json'],
] as const) {
  test(`the reading goes to ${name}`, async ($, on) => {
    const { writes } = world(on, { env })

    await $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed: ['rateLimits'] })

    expect(writes.map(w => w.path)).toEqual([file])
  })
}

test('with no home folder known, nothing is written', async ($, on) => {
  const { writes } = world(on, { env: {} })

  await $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed: ['rateLimits'] })

  expect(writes.length).toBe(0)
})

test('a failed write never fails the session, and is said once', async ($, on) => {
  const { writes, logs } = world(on, { isDiskBroken: true })
  const measure = () =>
    $.session.measure({ context: CONTEXT, rateLimits: [WEEK], changed: ['rateLimits'] })

  expect(await measure()).toEqual({ changed: ['rateLimits'] })
  expect(await measure()).toEqual({ changed: ['rateLimits'] })
  expect(writes.length).toBe(0)
  expect(logs).toEqual(['watchkeeper-usage: could not save the usage reading for Watchkeeper.'])
})
