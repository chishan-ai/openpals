import type { ReactNode } from 'react'
import type { MessageBlock, TaskId } from 'openpals-protocol'

type InlineSegment =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string }
  | { readonly kind: 'mention'; readonly value: string }
  | { readonly kind: 'task'; readonly value: TaskId }

const INLINE_TOKEN_RE = /(`[^`\n]+`)|((?:^|(?<=[^a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff_-]))@(?:[\u3400-\u9fff\uf900-\ufaff][a-z0-9\u3400-\u9fff\uf900-\ufaff_-]{0,31}|[a-z0-9][a-z0-9\u3400-\u9fff\uf900-\ufaff_-]{1,31}))|\b(task-\d+)\b/g

function tokenizeInline(text: string): InlineSegment[] {
  const out: InlineSegment[] = []
  let lastIndex = 0
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      out.push({ kind: 'text', value: text.slice(lastIndex, idx) })
    }
    const [full, codeTok, mentionTok, taskTok] = match
    if (codeTok) {
      out.push({ kind: 'code', value: codeTok.slice(1, -1) })
    } else if (mentionTok) {
      out.push({ kind: 'mention', value: mentionTok })
    } else if (taskTok) {
      out.push({ kind: 'task', value: taskTok as TaskId })
    } else {
      out.push({ kind: 'text', value: full })
    }
    lastIndex = idx + full.length
  }
  if (lastIndex < text.length) {
    out.push({ kind: 'text', value: text.slice(lastIndex) })
  }
  return out
}

type BlockSegment =
  | { readonly kind: 'prose'; readonly text: string }
  | { readonly kind: 'fence'; readonly lang: string; readonly code: string }

const FENCE_RE = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g

function splitFences(bodyMd: string): BlockSegment[] {
  const out: BlockSegment[] = []
  let lastIndex = 0
  for (const match of bodyMd.matchAll(FENCE_RE)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      out.push({ kind: 'prose', text: bodyMd.slice(lastIndex, idx) })
    }
    out.push({
      kind: 'fence',
      lang: (match[1] ?? '').trim(),
      code: (match[2] ?? '').replace(/\n$/, ''),
    })
    lastIndex = idx + match[0].length
  }
  if (lastIndex < bodyMd.length) {
    out.push({ kind: 'prose', text: bodyMd.slice(lastIndex) })
  }
  return out
}

export function MessageContent(props: {
  readonly bodyMd: string
  readonly blocks?: readonly MessageBlock[]
  readonly onSelectTask?: (taskId: TaskId) => void
}) {
  const segments = splitFences(props.bodyMd)
  const taskRefBlocks = (props.blocks ?? []).filter(
    b => b.type === 'task_ref' && typeof b.data?.taskId === 'string',
  )

  const renderInline = (text: string, keyPrefix: string): ReactNode[] =>
    tokenizeInline(text).map((tok, i) => {
      const key = `${keyPrefix}-${i}`
      switch (tok.kind) {
        case 'text':
          return <span key={key}>{tok.value}</span>
        case 'code':
          return (
            <code key={key} className="mp-inline-code">
              {tok.value}
            </code>
          )
        case 'mention':
          return (
            <span key={key} className="mp-mention-chip">
              {tok.value}
            </span>
          )
        case 'task':
          return props.onSelectTask ? (
            <button
              key={key}
              type="button"
              className="mp-task-chip"
              onClick={() => props.onSelectTask?.(tok.value)}
            >
              {tok.value}
            </button>
          ) : (
            <span key={key} className="mp-task-chip">
              {tok.value}
            </span>
          )
      }
    })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '13px', lineHeight: '20px' }}>
        {segments.map((seg, idx) =>
          seg.kind === 'fence' ? (
            <pre key={`f-${idx}`} className="mp-code-block">
              {seg.lang && (
                <div
                  style={{
                    fontSize: '10px',
                    color: 'var(--dsw-alias-label-tertiary)',
                    marginBottom: '4px',
                    userSelect: 'none',
                  }}
                >
                  {seg.lang}
                </div>
              )}
              <code>{seg.code}</code>
            </pre>
          ) : (
            <span key={`p-${idx}`}>{renderInline(seg.text, `p-${idx}`)}</span>
          ),
        )}
      </div>

      {taskRefBlocks.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {taskRefBlocks.map((b, idx) => {
            const taskId = String(b.data?.taskId) as TaskId
            const subject = typeof b.data?.subject === 'string' ? b.data.subject : undefined
            const label = subject ? `${taskId} · ${subject}` : taskId
            return props.onSelectTask ? (
              <button
                key={`tr-${idx}-${taskId}`}
                type="button"
                className="mp-task-chip"
                onClick={() => props.onSelectTask?.(taskId)}
              >
                {label}
              </button>
            ) : (
              <span key={`tr-${idx}-${taskId}`} className="mp-task-chip">
                {label}
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}
