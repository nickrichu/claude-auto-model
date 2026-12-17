import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

type Sent = { model: string; effort?: string | number; agentId?: string }

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

// The stand-in classifier answers by keywords in the message, as Haiku would by meaning.
const CLASSIFIER: [RegExp, string][] = [
  [/2\+2/, 'haiku low'],
  [/architecture/, 'opus high'],
  [/rename the variable/, 'sonnet medium'],
  [/launch both/, 'haiku low approve'],
  [/read the result/, 'sonnet medium outcome'],
  [/go ahead/, 'same'],
  [/mumble/, 'banana'],
  [/final review of the gate/, 'fable high critical'],
  [/agent report/, 'fable xhigh'],
]

function engine(on: On, contextTokens: () => number) {
  const sent: Sent[] = []
  const spawned: (string | undefined)[] = []
  mock.store(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'auto-model' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: contextTokens(), window: 200000 }, rateLimits: [] } }))
  on('model.complete', (_, e) => {
    const text = CLASSIFIER.find(([pattern]) => pattern.test(e.prompt))?.[1] ?? 'sonnet medium'

    return { value: { isAnswered: true, text, usage: USAGE } }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, effort: e.effort, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE, model: e.model } }
  })
  on('turn.complete', () => ({ text: '' }))
  on('agent.spawn', (_, e) => {
    spawned.push(e.model)

    return { model: e.model ?? e.parentModel, agentId: `agent-${spawned.length}` }
  })

  return { sent, spawned }
}

async function turn($: Engine, turnId: string, text: string, agentId?: string) {
  await $.turn.start({ turnId, text, agentId })
  const stream = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1, agentId })
  for await (const _ of stream) {
    // drained
  }
  await stream.result
  await $.turn.complete({ turnId, answer: '', durationMs: 1, isAborted: false, reason: 'answer', agentId })
}

async function command($: Engine, args: string) {
  return $.command.run({ command: 'auto-model', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
}

async function spawn($: Engine, prompt: string, model?: string) {
  return $.agent.spawn({
    tool_use_id: 'toolu_test',
    prompt,
    description: 'a task',
    subagentType: 'general-purpose',
    provider: { plugin: 'engine' } as never,
    model,
    parentModel: 'claude-opus-5-5',
    background: true,
    fork: false,
  })
}

test('routes each prompt to a model family alias and an effort, and keeps the route on a follow-up', async ($, on) => {
  const { sent } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'What is 2+2?')
  await turn($, 't2', 'Propose an architecture for sharding our event store')
  await turn($, 't3', 'ok go ahead')

  expect(sent).toEqual([
    { model: 'sonnet', effort: 'medium' },
    { model: 'opus', effort: 'high' },
    { model: 'opus', effort: 'high' },
  ])
})

test('an approval or launch never routes below the turn before it', async ($, on) => {
  const { sent } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'Propose an architecture for sharding our event store')
  await turn($, 't2', 'Go: launch both')
  await turn($, 't3', 'What is 2+2?')

  expect(sent).toEqual([
    { model: 'opus', effort: 'high' },
    { model: 'opus', effort: 'high' },
    { model: 'sonnet', effort: 'medium' },
  ])
})

test('an outcome read is raised to the outcome floor, and the floor can be changed', async ($, on) => {
  const { sent } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'Now read the result of the confirmation run')
  await command($, 'outcome opus xhigh')
  await turn($, 't2', 'Now read the result of the confirmation run')

  expect(sent).toEqual([
    { model: 'opus', effort: 'high' },
    { model: 'opus', effort: 'xhigh' },
  ])
})

test('does not move a long context to a cheaper model', async ($, on) => {
  let tokens = 1000
  const { sent } = engine(on, () => tokens)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'Propose an architecture for sharding our event store')
  tokens = 120000
  await turn($, 't2', 'What is 2+2?')

  expect(sent).toEqual([
    { model: 'opus', effort: 'high' },
    { model: 'opus', effort: 'medium' },
  ])
})

test('an unreadable verdict keeps the previous route, and passes through when there is none', async ($, on) => {
  const { sent } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'mumble')
  await turn($, 't2', 'Please rename the variable')
  await turn($, 't3', 'mumble')

  expect(sent).toEqual([
    { model: 'claude-opus-5-5', effort: 'high' },
    { model: 'sonnet', effort: 'medium' },
    { model: 'sonnet', effort: 'medium' },
  ])
})

test('a subagent without a named model is routed by its brief; a named model is left alone', async ($, on) => {
  const { sent, spawned } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const routed = await spawn($, 'Please rename the variable in utils.ts')
  const named = await spawn($, 'Propose an architecture for sharding', 'haiku')
  await turn($, 's1', 'Please rename the variable in utils.ts', 'agent-1')
  await turn($, 's2', 'Propose an architecture for sharding', 'agent-2')

  expect(spawned).toEqual(['sonnet', 'haiku'])
  expect(routed).toEqual({ model: 'sonnet', agentId: 'agent-1' })
  expect(named).toEqual({ model: 'haiku', agentId: 'agent-2' })
  expect(sent).toEqual([
    { model: 'claude-opus-5-5', effort: 'medium', agentId: 'agent-1' },
    { model: 'claude-opus-5-5', effort: 'high', agentId: 'agent-2' },
  ])
})

test('off passes everything through, subagents included', async ($, on) => {
  const { sent, spawned } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await command($, 'off')
  await spawn($, 'Please rename the variable')
  await turn($, 't1', 'What is 2+2?')
  await command($, 'on')
  await command($, 'subagents off')
  await spawn($, 'Please rename the variable')
  await turn($, 't2', 'What is 2+2?')

  expect(spawned).toEqual([undefined, undefined])
  expect(sent).toEqual([
    { model: 'claude-opus-5-5', effort: 'high' },
    { model: 'sonnet', effort: 'medium' },
  ])
})

test('your own turns never route below the floor; subagents may use any model; the floor can be changed', async ($, on) => {
  const { sent, spawned } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'What is 2+2?')
  await spawn($, 'What is 2+2?')
  await command($, 'floor haiku low')
  await turn($, 't2', 'What is 2+2?')

  expect(spawned).toEqual(['haiku'])
  expect(sent).toEqual([
    { model: 'sonnet', effort: 'medium' },
    { model: 'haiku', effort: 'low' },
  ])
})

test('an unknown context size never steps down to a cheaper model; a known share or the last request size decides', async ($, on) => {
  let context: { tokens?: number; percent?: number; window: number } = { window: 200000 }
  const sent: { model: string; effort?: string | number }[] = []
  mock.store(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'auto-model' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, context, rateLimits: [] } }))
  on('model.complete', (_, e) => ({
    value: { isAnswered: true, text: /architecture/.test(e.prompt) ? 'opus high' : 'haiku low', usage: USAGE },
  }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, effort: e.effort })

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE, input_tokens: 90000, model: e.model } }
  })
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'Propose an architecture for sharding our event store')
  await turn($, 't2', 'What is 2+2?')
  context = { percent: 10, window: 200000 }
  await turn($, 't3', 'What is 2+2?')

  expect(sent).toEqual([
    { model: 'opus', effort: 'high' },
    { model: 'opus', effort: 'medium' },
    { model: 'sonnet', effort: 'medium' },
  ])
})

test('fable is used only with the critical flag; fable alone routes to opus', async ($, on) => {
  const { sent } = engine(on, () => 1000)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  await turn($, 't1', 'Do the final review of the gate code before the run')
  await turn($, 't2', 'Here is an agent report on the suite')

  expect(sent).toEqual([
    { model: 'fable', effort: 'high' },
    { model: 'opus', effort: 'xhigh' },
  ])
})
