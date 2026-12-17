import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Config, Decision, Effort, Family, Flag, Route } from '../types'

const last = atom({ plugin: 'auto-model', key: 'last' } as const, null)

// Cheapest first. Routes name a family alias, which Claude Code resolves to that family's latest model,
// so a new model release is picked up with no change here.
const FAMILIES: readonly Family[] = ['haiku', 'sonnet', 'opus', 'fable']
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const FLAGS: readonly Flag[] = ['approve', 'outcome', 'critical']
const TRACE_ROWS = 2000

const DEFAULTS: Config = {
  isOn: true,
  classifier: 'haiku',
  keepModelAboveTokens: 40000,
  routeSubagents: true,
  outcomeFloor: { model: 'opus', effort: 'high' },
  // The turns the person reads: enough model to answer in detail without guessing.
  mainFloor: { model: 'sonnet', effort: 'medium' },
}

const SYSTEM = `You route requests sent to a coding agent. Pick the model and the reasoning effort the request needs, and flag two kinds of turn. Answer with one line and nothing else:
<model> <effort> [approve] [outcome] [critical]
or, for a short follow-up that only continues the previous task ("ok", "continue", "status?"):
same [approve] [outcome]

Models, cheapest first:
haiku - mechanical work with no judgement whose result a tool checks: running a known command, a count or status read, formatting, a rename, an exact edit that is already fully specified. Never for answering a question someone will rely on.
sonnet - ordinary work, and most questions: answering a question accurately and in detail, explaining, writing or fixing code to a clear spec, writing tests, drafting text, summarising research, a well-scoped change across a few files.
opus - judgement: a question whose answer needs reasoning across a lot of context or several sources, design or architecture, review, a bug whose cause is unknown, coordinating several steps or agents, choosing between options, a large refactor, planning.
fable - critical work only, always together with the critical flag, where a mistake is costly or hard to undo and the strongest reasoning is worth its price: the review before a run that spends data or results that cannot be reused, a final review of code or rules that gate real decisions, a security or data-loss risk, an irreversible change, or a hard problem other models have already failed at. Never for status updates, reports from other agents or jobs, test or suite results, routine reviews, coordination, scheduling, merging or relaying. When unsure between opus and fable, answer opus.

Effort, chosen separately from the model by how much thinking the request needs: low (answer directly), medium, high, xhigh, max (the hardest reasoning).

Flags, added only when they apply:
approve - the message approves, confirms, chooses or launches something already proposed ("go", "yes, run it", "approved", "launch both", "ship it", picking an offered option).
outcome - the request reads or interprets the results of a test, experiment, evaluation or production run, where that reading drives a decision.
critical - this request is itself one of fable's cases above. Required whenever you answer fable; without it fable is not used.`

const COMMAND_HELP = 'on | off | keep <tokens> | floor <model> <effort> | outcome <model> <effort> | subagents on|off | reset | log [n] | status'

const modelRank = (model: string): number => FAMILIES.findIndex(family => model.includes(family))

const effortRank = (effort: Effort): number => EFFORTS.indexOf(effort)

const isModel = (model: string | undefined): model is string =>
  model !== undefined && (FAMILIES.includes(model as Family) || model.startsWith('claude-'))

const short = (model: string): string => model.replace(/^claude-/, '')

// The higher of two routes, model and effort each on their own.
const atLeast = <T extends Route>(route: T, floor: Route): T => ({
  ...route,
  model: modelRank(floor.model) > modelRank(route.model) ? floor.model : route.model,
  effort: effortRank(floor.effort) > effortRank(route.effort) ? floor.effort : route.effort,
})

const label = (decision: Decision): string => {
  const flags = decision.flags.length === 0 ? '' : ` [${decision.flags.join(', ')}]`
  const answered =
    decision.answeredBy !== undefined && decision.answeredBy !== decision.model ? ` → ${short(decision.answeredBy)}` : ''
  const note = decision.note === undefined ? '' : ` (${decision.note})`

  return `auto · ${decision.model} · ${decision.effort}${flags}${answered}${note}`
}

async function loadConfig($: EngineInterface): Promise<Config> {
  const saved = ((await $.store.get('config')) ?? {}) as Partial<Config>

  return {
    ...DEFAULTS,
    ...saved,
    outcomeFloor: { ...DEFAULTS.outcomeFloor, ...saved.outcomeFloor },
    mainFloor: { ...DEFAULTS.mainFloor, ...saved.mainFloor },
  }
}

type Verdict = { route?: Route; isSame: boolean; flags: Flag[]; raw: string }

// One Haiku call: the model family, the effort and the flags for this message.
async function classify($: EngineInterface, config: Config, text: string, previous: Route | undefined): Promise<Verdict | undefined> {
  const reply = await $.model.complete({
    model: config.classifier,
    system: SYSTEM,
    prompt: `Previous route: ${previous === undefined ? 'none' : `${previous.model} ${previous.effort}`}\n\n<message>\n${text.slice(0, 6000)}\n</message>`,
    maxTokens: 24,
    timeoutMs: 6000,
  })
  if (!reply.isAnswered) {
    return undefined
  }
  const raw = reply.text.trim().toLowerCase().split('\n')[0] ?? ''
  const words: string[] = raw.match(/[a-z]+/g) ?? []
  const flags = FLAGS.filter(flag => words.includes(flag))
  if (words[0] === 'same') {
    return { isSame: true, flags, raw }
  }
  const [model, effort] = words
  if (!FAMILIES.includes(model as Family) || !EFFORTS.includes(effort as Effort)) {
    return undefined
  }

  // Fable needs two signals: the family and the critical flag. Either alone routes to opus.
  const family = model === 'fable' && !flags.includes('critical') ? 'opus' : (model as Family)

  return { route: { model: family, effort: effort as Effort }, isSame: false, flags, raw }
}

// The override rules, applied after the classifier: an approval or launch never routes below the turn before it,
// and an outcome read never routes below the outcome floor.
function applyRules(route: Route, flags: Flag[], previous: Route | undefined, config: Config): Route {
  const approved = flags.includes('approve') && previous !== undefined ? atLeast(route, previous) : route

  return flags.includes('outcome') ? atLeast(approved, config.outcomeFloor) : approved
}

type Trace = { rows?: Record<string, unknown>[] }

// Every routing decision, kept across sessions (the newest TRACE_ROWS) for `/auto-model log` and later review.
async function record($: EngineInterface, trace: Trace, row: Record<string, unknown>): Promise<void> {
  trace.rows = trace.rows ?? (((await $.store.get('trace')) ?? []) as Record<string, unknown>[])
  trace.rows.push({ time: new Date().toISOString(), ...row })
  trace.rows.splice(0, Math.max(0, trace.rows.length - TRACE_ROWS))
  await $.store.set('trace', trace.rows)
}

// A cheaper model reads none of the cache the current one has warmed, so a long context stays where it is.
async function settle($: EngineInterface, planned: Decision, warm: string, lastSent: number): Promise<Decision> {
  if (modelRank(planned.model) >= modelRank(warm)) {
    return planned
  }
  const config = await loadConfig($)
  // The session reports its context size only after a response, and may leave it out. Fall back to the window share,
  // then to the size of the last request this plugin saw. When none is known, keep the warm model: a step down
  // re-reads the whole context uncached, so an unknown size must not count as a small one.
  const context = (await $.session.usage()).context
  const fromShare = context.percent === undefined ? undefined : Math.round((context.percent / 100) * context.window)
  const tokens = context.tokens ?? fromShare ?? (lastSent > 0 ? lastSent : undefined)
  if (tokens !== undefined && tokens <= config.keepModelAboveTokens) {
    return planned
  }
  const size = tokens === undefined ? 'context size unknown' : `${Math.round(tokens / 1000)}k tokens cached`

  return { ...planned, model: warm, note: `kept ${short(warm)}: ${size}` }
}

export const register: Register = on => {
  let previous: Decision | undefined
  let warmModel: string | undefined
  let lastSent = 0
  const byTurn = new Map<string, Decision>()
  const byAgent = new Map<string, Decision>()
  const history: Decision[] = []
  const trace: Trace = {}

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'auto-model', description: `Auto model/effort routing: ${COMMAND_HELP}` })

    return next(e)
  })

  on('command.run', { command: 'auto-model' }, async ($, e) => {
    const [verb = 'status', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)
    const config = await loadConfig($)

    if (verb === 'on' || verb === 'off') {
      await $.store.set('config', { ...config, isOn: verb === 'on' })
      if (verb === 'off') {
        await update($, last, () => null)
        $.ui.status(undefined)
      }

      return { text: `Auto model routing is ${verb}.` }
    }
    if (verb === 'outcome') {
      const [model, effort] = rest
      if (!isModel(model) || !EFFORTS.includes(effort as Effort)) {
        return { text: `Usage: /auto-model outcome <${FAMILIES.join('|')}|claude-…> <${EFFORTS.join('|')}>` }
      }
      await $.store.set('config', { ...config, outcomeFloor: { model, effort: effort as Effort } })

      return { text: `Outcome reads route to at least ${model} · ${effort}.` }
    }
    if (verb === 'floor') {
      const [model, effort] = rest
      if (!isModel(model) || !EFFORTS.includes(effort as Effort)) {
        return { text: `Usage: /auto-model floor <${FAMILIES.join('|')}|claude-…> <${EFFORTS.join('|')}>` }
      }
      await $.store.set('config', { ...config, mainFloor: { model, effort: effort as Effort } })

      return { text: `Your own turns route to at least ${model} · ${effort}.` }
    }
    if (verb === 'subagents') {
      const [state] = rest
      if (state !== 'on' && state !== 'off') {
        return { text: 'Usage: /auto-model subagents on|off' }
      }
      await $.store.set('config', { ...config, routeSubagents: state === 'on' })

      return { text: `Subagents without a named model are ${state === 'on' ? 'routed' : 'left alone'}.` }
    }
    if (verb === 'keep') {
      const tokens = Number(rest[0])
      if (!Number.isInteger(tokens) || tokens < 0) {
        return { text: 'Usage: /auto-model keep <tokens>' }
      }
      await $.store.set('config', { ...config, keepModelAboveTokens: tokens })

      return { text: `A cheaper model is not switched to above ${tokens} context tokens.` }
    }
    if (verb === 'reset') {
      await $.store.delete('config')

      return { text: 'Auto model routing is back to its defaults.' }
    }
    if (verb === 'log') {
      const count = rest[0] === undefined ? 20 : Number(rest[0])
      const saved = ((await $.store.get('trace')) ?? []) as Record<string, unknown>[]

      return {
        text: saved.length === 0 ? 'No routed turns yet.' : saved.slice(-Math.max(1, count)).map(row => JSON.stringify(row)).join('\n'),
      }
    }
    if (verb !== 'status') {
      return { text: `Usage: /auto-model ${COMMAND_HELP}` }
    }
    const recent = history.slice(-10).map(decision => `  ${label(decision)}`)

    return {
      text: [
        `Auto model routing is ${config.isOn ? 'on' : 'off'} (classifier ${config.classifier}).`,
        `  models: ${FAMILIES.join(', ')} (latest of each); efforts: ${EFFORTS.join(', ')}`,
        `  your own turns: at least ${config.mainFloor.model} · ${config.mainFloor.effort}`,
        `  approve or launch: never below the turn before it`,
        `  outcome read: at least ${config.outcomeFloor.model} · ${config.outcomeFloor.effort}`,
        `  subagents without a named model: ${config.routeSubagents ? 'routed' : 'left alone'}`,
        `  no downgrade above ${config.keepModelAboveTokens} context tokens`,
        recent.length === 0 ? 'No routed turns yet.' : 'Recent turns:',
        ...recent,
      ].join('\n'),
    }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }
    const config = await loadConfig($)
    if (!config.isOn) {
      return next(e)
    }
    const text = e.text.trim()
    const verdict: Verdict | undefined =
      text === '' ? { isSame: true, flags: [], raw: 'same' } : await classify($, config, text, previous).catch(() => undefined)
    const base = verdict?.route ?? previous
    if (base !== undefined) {
      const flags = verdict?.flags ?? []
      const route = atLeast(applyRules({ model: base.model, effort: base.effort }, flags, previous, config), config.mainFloor)
      byTurn.set(e.turnId, { ...route, flags, verdict: verdict?.raw ?? 'unclassified' })
    }
    await record($, trace, {
      at: 'turn.start',
      turnId: e.turnId,
      verdict: verdict?.raw ?? 'unclassified',
      routed: byTurn.has(e.turnId) ? `${byTurn.get(e.turnId)?.model} ${byTurn.get(e.turnId)?.effort}` : 'passthrough',
    })

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const config = await loadConfig($)
    // A named model, a fork, a resumed run and a workflow's agent keep what they were given.
    if (!config.isOn || !config.routeSubagents || e.model !== undefined || e.fork || e.resume !== undefined || e.workflow !== undefined) {
      return next(e)
    }
    const verdict = await classify($, config, `${e.description}\n\n${e.prompt}`, undefined).catch(() => undefined)
    if (verdict?.route === undefined) {
      return next(e)
    }
    const route = applyRules(verdict.route, verdict.flags, undefined, config)
    const decision: Decision = { ...route, flags: verdict.flags, verdict: verdict.raw }
    const result = await next({ ...e, model: decision.model })
    if ('agentId' in result && result.agentId !== undefined) {
      byAgent.set(result.agentId, decision)
      await record($, trace, { at: 'agent.spawn', agentId: result.agentId, description: e.description, ...decision, answeredBy: result.model })
    }

    return result
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      const routed = byAgent.get(e.agentId)
      if (routed === undefined) {
        return yield* next(e)
      }

      return yield* next({ ...e, effort: routed.effort })
    }
    const planned = byTurn.get(e.turnId)
    if (planned === undefined) {
      return yield* next(e)
    }
    const decision = e.index === 0 ? await settle($, planned, warmModel ?? e.model, lastSent) : planned
    byTurn.set(e.turnId, decision)
    const result = yield* next({ ...e, model: decision.model, effort: decision.effort })
    const used = result.usage
    if (used != null) {
      lastSent = (used.input_tokens ?? 0) + (used.cache_read_input_tokens ?? 0) + (used.cache_creation_input_tokens ?? 0)
    }
    warmModel = decision.model
    if (e.index === 0) {
      const shown: Decision = { ...decision, answeredBy: result.usage?.model }
      previous = shown
      history.push(shown)
      history.splice(0, Math.max(0, history.length - 20))
      await record($, trace, { at: 'turn.step', turnId: e.turnId, sessionModel: e.model, ...shown })
      await update($, last, () => shown)
      $.ui.status(label(shown))
    }

    return result
  })

  on('turn.complete', ($, e, next) => {
    byTurn.delete(e.turnId)

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, last)
    if (shown === null || e.props.hasSurvey) {
      return next(e)
    }
    const { Text } = $.ui.resolve(e)

    return <Text dimColor>{label(shown)}</Text>
  })
}
