import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AuthedRequest } from '../../app/types'
import { formatDateTime, toErrorMessage } from '../../utils/format'

type MarkState = { score?: string | null; status?: string; reason?: string; title?: string; score_count?: number }
type HistoryEntry = {
  id: number; student_id: number | null; action: string; actor__username: string | null
  before: MarkState; after: MarkState; created_at: string
}

function describe(state: MarkState) {
  if (state.title) return `${state.title} (${state.score_count ?? 0} saved scores)`
  if (state.status === 'EXCUSED') return 'Excused'
  return state.score ?? 'Pending'
}

export function GradebookHistoryPanel({ api, schedule, item, student }: {
  api: AuthedRequest; schedule: number; item?: number; student?: number
}) {
  const [open, setOpen] = useState(false)
  const params = new URLSearchParams()
  if (item) params.set('item', String(item))
  if (student) params.set('student', String(student))
  const history = useQuery({
    queryKey: ['gradebook-history', schedule, item, student], enabled: open,
    queryFn: ({ signal }) => api<HistoryEntry[]>(`/grades/gradebook/${schedule}/history/?${params}`, { signal }),
    staleTime: 0, gcTime: 0,
  })

  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{item ? 'Recent changes for this item' : 'Recent grade changes'}</summary>
    {open && history.isPending ? <p role="status">Loading changes…</p> : null}
    {history.isError ? <p role="alert">{toErrorMessage(history.error)} <button type="button" onClick={() => void history.refetch()}>Retry</button></p> : null}
    {history.data?.length === 0 ? <p>No recorded changes for this selection.</p> : null}
    {history.data?.length ? <ul>{history.data.map((change) => <li key={change.id}>
      <strong>{change.action.replaceAll('_', ' ').toLowerCase()}</strong> · {describe(change.before)} → {describe(change.after)}
      <br /><small>{change.actor__username ?? 'Unknown user'} · {formatDateTime(change.created_at)}{change.student_id ? ` · Student ID ${change.student_id}` : ''}</small>
      {change.after.reason ? <p>{change.after.reason}</p> : null}
    </li>)}</ul> : null}
  </details>
}
