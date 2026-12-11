export declare const WRITE_TOOLS: readonly string[]
export declare const CREATE_TOOL: string
export declare const WRITE_PROJECT: string
export declare function atlassianToolVerdict(tool: string, args?: unknown): 'allow' | 'refuse'
export declare function refusedAsk(text: string, connectorTools?: readonly string[]): string | null
export declare function guardedFetch(real: typeof fetch, log: { requests: number; calls: Array<{ tool: string; verdict: string }> }): typeof fetch
