export type Family = 'haiku' | 'sonnet' | 'opus' | 'fable'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type Flag = 'approve' | 'outcome' | 'critical'

// `model` is a family alias (resolved by Claude Code to that family's latest model) or a full `claude-…` id.
export type Route = { model: string; effort: Effort }

export type Config = {
  isOn: boolean
  classifier: string
  keepModelAboveTokens: number
  routeSubagents: boolean
  outcomeFloor: Route
  mainFloor: Route
}

export type Decision = Route & {
  flags: Flag[]
  verdict: string
  note?: string
  answeredBy?: string
}

declare module 'claude-code' {
  interface PluginState {
    'auto-model': { last: Decision | null }
  }
}
