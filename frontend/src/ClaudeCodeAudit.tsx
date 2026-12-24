import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from './AuthContext'
import { apiFetch, throwApiError } from './api'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  TerminalSquare, MessageSquare, ShieldCheck, RefreshCw, Download,
  ChevronDown, ChevronRight, User, Clock, Hash, AlertCircle,
} from 'lucide-react'

type CliAuditEntry = {
  id: number
  response_id: string
  timestamp_utc: string
  source_type: string
  user_id: string
  user_display_name: string
  ai_system: string
  model_version: string
  input_text: string
  output_text: string
  session_id: string | null
  session_type: string | null
  duration_ms: number | null
  hostname: string | null
  entry_hash: string
}

type SessionGroup = {
  sessionId: string
  key: string
  userId: string
  userName: string
  hostname: string | null
  durationMs: number | null
  firstTs: string
  exchanges: number
  entries: CliAuditEntry[]
}

const PAGE_SIZE = 200
const POLL_INTERVAL = 15_000

function formatTs(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

function formatDuration(ms: number | null): string {
  if (typeof ms !== 'number' || ms <= 0) return '—'
  const secs = Math.round(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  return `${mins}m ${secs % 60}s`
}

function groupSessions(entries: CliAuditEntry[]): SessionGroup[] {
  const map = new Map<string, SessionGroup>()
  for (const entry of entries) {
    const sessionId = entry.session_id
    const key = sessionId || entry.response_id
    let group = map.get(key)
    if (!group) {
      group = {
        sessionId: sessionId || '',
        key,
        userId: entry.user_id,
        userName: entry.user_display_name,
        hostname: entry.hostname,
        durationMs: entry.session_id ? entry.duration_ms : null,
        firstTs: entry.timestamp_utc,
        exchanges: 0,
        entries: [],
      }
      map.set(group.key, group)
    }
    if (entry.input_text !== '(interactive session)') group.exchanges += 1
    if (!group.firstTs || entry.timestamp_utc < group.firstTs) {
      group.firstTs = entry.timestamp_utc
    }
    if (entry.session_id && entry.duration_ms) group.durationMs = entry.duration_ms
    group.entries.push(entry)
  }
  return Array.from(map.values()).sort(
    (a, b) => (b.firstTs < a.firstTs ? -1 : b.firstTs > a.firstTs ? 1 : 0)
  )
}

function toCsv(groups: SessionGroup[]): string {
  const esc = (v: string | number | null | undefined) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const header = ['timestamp', 'user', 'session', 'type', 'duration_ms', 'hostname', 'question', 'answer']
  const rows = groups.flatMap((g) =>
    g.entries.map((e) =>
      [e.timestamp_utc, e.user_display_name, g.key, e.session_type, e.duration_ms, e.hostname, e.input_text, e.output_text]
        .map(esc)
        .join(',')
    )
  )
  return [header.join(','), ...rows].join('\n')
}

export function ClaudeCodeAudit() {
  const { token } = useAuth()
  const [entries, setEntries] = useState<CliAuditEntry[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const toggleExpanded = (key: string) => {
    const next = new Set(expanded)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setExpanded(next)
  }

  const load = useCallback(async () => {
    setIsLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        source_type: 'claude_code_cli',
      })
      const response = await apiFetch(`/api/audit-logs?${params}`, token)
      if (!response.ok) await throwApiError(response, 'Failed to load Claude Code sessions')
      const data: CliAuditEntry[] = await response.json()
      data.sort((a, b) => b.id - a.id)
      setEntries(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sessions')
    } finally {
      setIsLoading(false)
    }
  }, [token])

  useEffect(() => {
    load()
    pollRef.current = setInterval(load, POLL_INTERVAL)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [load])

  const groups = groupSessions(entries)

  const exportCsv = () => {
    const blob = new Blob([toCsv(groups)], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `claude-code-audit-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex h-full flex-col gap-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-600 text-white shadow-sm">
            <TerminalSquare className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Claude Code Audit</h2>
            <p className="text-xs text-slate-500">
              Terminal Claude Code interactions, verified on the immutable audit chain.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={load}
            className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-600 shadow-sm transition-colors hover:bg-slate-50"
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            onClick={exportCsv}
            className="flex items-center gap-2 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-blue-700"
          >
            <Download className="h-4 w-4" />
            Export CSV
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {isLoading && entries.length === 0 ? (
          <div className="flex items-center justify-center py-16 text-sm text-slate-400">
            Loading sessions…
          </div>
        ) : groups.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
            <TerminalSquare className="h-10 w-10 text-slate-300" />
            <p className="text-sm text-slate-500">
              No Claude Code sessions captured yet.
            </p>
            <p className="max-w-md text-xs leading-relaxed text-slate-400">
              Install the CLI wrapper, then open a terminal and type{' '}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs">claude</code>.
              When you exit the session, the conversation is posted here automatically.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3 pb-6">
            {groups.map((group) => (
              <div
                key={group.key}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"
              >
                <button
                  onClick={() => toggleExpanded(group.key)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                    {expanded.has(group.key) ? (
                      <ChevronDown className="h-4 w-4" />
                    ) : (
                      <ChevronRight className="h-4 w-4" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="text-sm font-semibold text-slate-800">
                        {group.sessionId
                          ? `Session · ${group.sessionId.slice(0, 8)}…`
                          : 'One-shot command'}
                      </span>
                      <span className="flex items-center gap-1 text-xs text-slate-500">
                        <User className="h-3.5 w-3.5" />
                        {group.userName}
                      </span>
                      <span className="flex items-center gap-1 text-xs text-slate-500">
                        <Clock className="h-3.5 w-3.5" />
                        {formatTs(group.firstTs)}
                      </span>
                      <span className="flex items-center gap-1 text-xs text-slate-500">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {formatDuration(group.durationMs)}
                      </span>
                      {group.hostname && (
                        <span className="flex items-center gap-1 text-xs text-slate-400">
                          <Hash className="h-3.5 w-3.5" />
                          {group.hostname}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-400">
                      {group.entries.length} record{group.entries.length === 1 ? '' : 's'} ·{' '}
                      {group.exchanges} exchange{group.exchanges === 1 ? '' : 's'}
                    </div>
                  </div>
                </button>

                {expanded.has(group.key) && (
                  <div className="border-t border-slate-100 bg-slate-50/60 px-4 py-3">
                    <div className="flex flex-col gap-2">
                      {group.entries.map((entry) => (
                        <div
                          key={entry.response_id}
                          className="rounded-lg border border-slate-200 bg-white p-3"
                        >
                          <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs">
                            <span
                              className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                                entry.input_text.startsWith('(interactive session)')
                                  ? 'bg-amber-50 text-amber-700'
                                  : 'bg-blue-50 text-blue-700'
                              }`}
                            >
                              {entry.session_type === 'interactive' ? (
                                <TerminalSquare className="h-3 w-3" />
                              ) : (
                                <MessageSquare className="h-3 w-3" />
                              )}
                              {entry.session_type}
                            </span>
                            <span className="text-slate-400">{formatTs(entry.timestamp_utc)}</span>
                          </div>
                          {!entry.input_text.startsWith('(interactive session)') && (
                            <>
                              <p className="whitespace-pre-wrap break-words text-sm font-medium text-slate-800">
                                {entry.input_text}
                              </p>
                              {entry.output_text ? (
                                <div className="mt-1 rounded-md bg-slate-50 px-2.5 py-2 text-sm text-slate-800 prose prose-sm prose-slate max-w-none prose-p:my-1 prose-pre:bg-slate-900 prose-pre:text-slate-100 prose-code:text-pink-600 prose-code:before:content-none prose-code:after:content-none">
                                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{entry.output_text}</ReactMarkdown>
                                </div>
                              ) : (
                                <p className="mt-1 text-xs italic text-slate-400">no capture</p>
                              )}
                            </>
                          )}
                          <p className="mt-1.5 truncate font-mono text-[10px] text-slate-300">
                            {entry.entry_hash}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}