import { readdirSync, readFileSync } from 'fs'
import type { Dirent } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * Value-import cycles between hook modules.
 *
 * A cycle is harmless while every use sits inside a function, and a white
 * screen the moment one sits at module top level: `ENGINE_AUTH_KEY` read
 * `CLAUDE_AUTH_KEY` across a `useEngine` <-> `useLocalTools` cycle, and the
 * dev renderer threw "Cannot access ... before initialization" while the
 * bundled production build happened to order the modules safely. Put what two
 * hooks share in a leaf module (see `engineQueryKeys.ts`).
 *
 * Type-only imports are erased and do not count.
 */

/** Cycles that predate this test and only touch each other inside callbacks. */
const ALLOWED: string[][] = [
  // Pairs, as sorted module names; each use is inside a callback.
  ['useAppSettings', 'useLocalAgents']
]

const dir = __dirname

function moduleName(file: string): string {
  return file.replace(/\.tsx?$/, '')
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function edgesOf(src: string): string[] {
  const out: string[] = []
  const re = /\b(import|export)\s+(type\s+)?([^;'"]*?\bfrom\s*)?['"]\.\/([\w.-]+)['"]/g
  for (const m of stripComments(src).matchAll(re)) {
    if (m[2]) continue
    const clause = m[3] ?? ''
    const braces = clause.match(/\{([^}]*)\}/)
    if (braces && !clause.replace(braces[0], '').replace(/\bfrom\s*$/, '').trim()) {
      const names = braces[1].split(',').map((s) => s.trim()).filter(Boolean)
      if (names.length > 0 && names.every((n) => n.startsWith('type '))) continue
    }
    out.push(m[4])
  }
  return out
}

export function findCycles(graph: Map<string, string[]>): string[][] {
  const cycles: string[][] = []
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (n: string): void => {
    state.set(n, 1)
    stack.push(n)
    for (const next of graph.get(n) ?? []) {
      if (!graph.has(next)) continue
      if (state.get(next) === 1) cycles.push([...stack.slice(stack.indexOf(next)), next])
      else if (!state.has(next)) visit(next)
    }
    stack.pop()
    state.set(n, 2)
  }
  for (const n of graph.keys()) if (!state.has(n)) visit(n)
  return cycles
}

function buildGraph(): Map<string, string[]> {
  const files: Dirent[] = readdirSync(dir, { withFileTypes: true })
  const graph = new Map<string, string[]>()
  for (const f of files) {
    if (!f.isFile() || !/\.tsx?$/.test(f.name) || /\.test\.tsx?$/.test(f.name)) continue
    graph.set(moduleName(f.name), [])
  }
  for (const name of graph.keys()) {
    const file = [`${name}.ts`, `${name}.tsx`].find((n) => files.some((f) => f.name === n))!
    graph.set(name, edgesOf(readFileSync(join(dir, file), 'utf8')).map(moduleName))
  }
  return graph
}

describe('hook import cycles', () => {
  it('finds a cycle in a synthetic graph and ignores type-only imports', () => {
    const g = new Map([['a', ['b']], ['b', ['a']]])
    expect(findCycles(g)).toEqual([['a', 'b', 'a']])
    expect(edgesOf("import type { X } from './a'\nimport { type Y, type Z } from './b'\nimport { c } from './c'")).toEqual(['c'])
    expect(edgesOf("import {\n  A,\n  B\n} from './multi'\nexport * from './re'")).toEqual(['multi', 're'])
  })

  it('has no value-import cycle between hooks beyond the allowlist', () => {
    const allowed = new Set(ALLOWED.map((c) => [...c].sort().join(' <-> ')))
    const bad = findCycles(buildGraph()).filter((c) => {
      const members = [...new Set(c)].sort().join(' <-> ')
      return !allowed.has(members)
    })
    expect(bad.map((c) => c.join(' -> '))).toEqual([])
  })
})
