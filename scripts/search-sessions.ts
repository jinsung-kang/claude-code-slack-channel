#!/usr/bin/env bun
/**
 * Search the owner's recent Claude Code session transcripts for context.
 *
 *   bun scripts/search-sessions.ts [--days N] [--max N] <keyword> [keyword...]
 *
 * Reads ~/.claude/projects/<project>/<session>.jsonl modified within --days
 * (default 2) and matches keywords (case-insensitive, ANY keyword) against
 * conversation text only:
 *   - user prompts (string content / text blocks)
 *   - assistant text blocks
 * Tool calls, tool results (DB rows, file contents, command output), thinking
 * and sidechain (subagent) records are skipped — less noise, less sensitive
 * data. Sessions run by this bridge (EXCLUDE_PROJECT_DIRS) are skipped too.
 *
 * Output: per session, title + project + last activity, then up to --max
 * (default 8) matching snippets, newest first, each trimmed to ~400 chars.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

const args = process.argv.slice(2)
let days = 2
let maxPerSession = 8
const keywords: string[] = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]!
  if (a === '--days') days = Math.max(0.1, Number(args[++i]) || days)
  else if (a === '--max') maxPerSession = Math.max(1, Number(args[++i]) || maxPerSession)
  else keywords.push(a.toLowerCase())
}
if (keywords.length === 0) {
  console.error('usage: search-sessions.ts [--days N] [--max N] <keyword> [keyword...]')
  process.exit(2)
}

const ROOT = join(homedir(), '.claude', 'projects')
// The bridge's own claude -p sessions would just echo Slack threads back.
const EXCLUDE = (process.env['EXCLUDE_PROJECT_DIRS'] ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
const SNIPPET = 400

interface Hit {
  at: string
  role: string
  text: string
}

function textOf(rec: Record<string, unknown>): string {
  const msg = rec['message'] as Record<string, unknown> | undefined
  const c = msg?.['content']
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return (c as Record<string, unknown>[])
    .filter((b) => b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => b['text'] as string)
    .join('\n')
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  const idx = Math.min(
    ...keywords.map((k) => lower.indexOf(k)).filter((i) => i >= 0),
  )
  const start = Math.max(0, idx - SNIPPET / 3)
  const out = flat.slice(start, start + SNIPPET)
  return (start > 0 ? '…' : '') + out + (start + SNIPPET < flat.length ? '…' : '')
}

let projects: string[] = []
try {
  projects = readdirSync(ROOT)
} catch {
  console.log('(no ~/.claude/projects directory)')
  process.exit(0)
}

const results: { mtime: number; header: string; hits: Hit[] }[] = []
for (const proj of projects) {
  if (EXCLUDE.some((e) => proj === e || proj.endsWith(e))) continue
  const dir = join(ROOT, proj)
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    continue
  }
  for (const f of files) {
    const path = join(dir, f)
    let mtime = 0
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      continue
    }
    if (mtime < cutoff) continue
    let title = ''
    let cwd = ''
    const hits: Hit[] = []
    for (const line of readFileSync(path, 'utf-8').split('\n')) {
      if (!line) continue
      let rec: Record<string, unknown>
      try {
        rec = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (rec['type'] === 'custom-title' && typeof rec['customTitle'] === 'string') {
        title = rec['customTitle'] as string
        continue
      }
      if (rec['type'] !== 'user' && rec['type'] !== 'assistant') continue
      if (rec['isSidechain']) continue
      if (!cwd && typeof rec['cwd'] === 'string') cwd = rec['cwd'] as string
      const text = textOf(rec)
      if (!text) continue
      const lower = text.toLowerCase()
      if (!keywords.some((k) => lower.includes(k))) continue
      hits.push({
        at: typeof rec['timestamp'] === 'string' ? (rec['timestamp'] as string) : '',
        role: rec['type'] as string,
        text: snippet(text),
      })
    }
    if (hits.length === 0) continue
    results.push({
      mtime,
      header: `## ${title || basename(f, '.jsonl')}\n   project: ${cwd || proj} · last active: ${new Date(mtime).toISOString()}`,
      hits: hits.slice(-maxPerSession).reverse(),
    })
  }
}

if (results.length === 0) {
  console.log(`(no matches in the last ${days} day(s) for: ${keywords.join(', ')})`)
  process.exit(0)
}
results.sort((a, b) => b.mtime - a.mtime)
for (const r of results.slice(0, 10)) {
  console.log(r.header)
  for (const h of r.hits) console.log(`   [${h.at.slice(0, 16)} ${h.role}] ${h.text}`)
  console.log()
}
