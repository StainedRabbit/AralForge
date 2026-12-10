import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ApiError } from '../../api'
import type { AuthedRequest } from '../../app/types'
import type { SubjectSchedule } from '../../types'
import { formatDateTime, toErrorMessage } from '../../utils/format'
import { gradePublicationPeriodLabel } from '../../utils/grades'
import type { PublishedGradeSnapshot } from '../PublishedGradesPage'

type Release = {
  id: number
  revision: number
  period: string
  published_at: string
  withdrawn_at: string | null
  publication_note: string
  withdrawal_reason: string
}

type ReleaseStatus = { publishing_enabled: boolean; pilot_enabled: boolean; releases: Release[] }
type ReleasePreview = {
  student_count: number
  active_revision: number | null
  preview_revision: string
  has_unpublished_changes: boolean
  sample: PublishedGradeSnapshot
}

const periods = ['PRELIM', 'MIDTERM', 'PREFINAL', 'FINAL', 'OVERALL']

export function GradebookReleasePanel({ api, schedule }: { api: AuthedRequest; schedule: SubjectSchedule }) {
  const [open, setOpen] = useState(false)
  const [period, setPeriod] = useState('PRELIM')
  const [preview, setPreview] = useState<ReleasePreview | null>(null)
  const [note, setNote] = useState('')
  const [withdrawId, setWithdrawId] = useState<number | null>(null)
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState('')
  const [blockedStudents, setBlockedStudents] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [confirmPilot, setConfirmPilot] = useState(false)
  const path = `/grades/gradebook/${schedule.id}/release/`
  const status = useQuery({
    queryKey: ['gradebook-release', schedule.id],
    queryFn: ({ signal }) => api<ReleaseStatus>(path, { signal }),
    enabled: open,
  })

  async function submit(endpoint: string, body: Record<string, unknown>, success: string) {
    setBusy(true)
    setMessage('')
    try {
      await api(endpoint, { method: 'POST', body: JSON.stringify(body) })
      setPreview(null)
      setConfirmPilot(false)
      setWithdrawId(null)
      setNote('')
      setReason('')
      setMessage(success)
      void status.refetch()
    } catch (error) {
      setMessage(toErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function loadPreview() {
    setPreview(null)
    setBlockedStudents([])
    setBusy(true)
    setMessage('')
    try {
      setPreview(await api<ReleasePreview>('/grades/publications/preview/', {
        method: 'POST', body: JSON.stringify({ schedule: schedule.id, period }),
      }))
    } catch (error) {
      if (error instanceof ApiError && error.data && typeof error.data === 'object' && 'students' in error.data && Array.isArray(error.data.students)) {
        setBlockedStudents(error.data.students.map(Number).filter(Number.isInteger))
        setMessage('Resolve the incomplete grades before releasing this period.')
      } else {
        setMessage(toErrorMessage(error))
      }
    } finally {
      setBusy(false)
    }
  }

  return <details className="section-block" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Grade publication and release history</summary>
    {status.isPending && open ? <p role="status">Loading release history…</p> : null}
    {status.isError ? <p role="alert">{toErrorMessage(status.error)} <button type="button" onClick={() => void status.refetch()}>Retry</button></p> : null}
    {status.data && !status.data.publishing_enabled ? <p>Publishing controls are disabled.</p> : null}
    {status.data?.publishing_enabled && !status.data.pilot_enabled && schedule.is_active ? <div>
      <p>Students in this class currently see live grades.</p>
      {confirmPilot ? <>
        <p>Starting the pilot replaces live grades with teacher releases for this class. Students will see an awaiting-publication message until you release grades.</p>
        <button className="button button--primary" type="button" disabled={busy} onClick={() => void submit(path, {}, 'Publishing pilot enabled.')}>Start publishing pilot</button>{' '}
        <button className="button button--secondary" type="button" disabled={busy} onClick={() => setConfirmPilot(false)}>Cancel</button>
      </> : <button className="button button--secondary" type="button" onClick={() => setConfirmPilot(true)}>Set up publishing pilot</button>}
    </div> : null}
    {status.data?.publishing_enabled && status.data.pilot_enabled && schedule.is_active ? <div>
      <div className="admin-inline-form">
        <label className="admin-field"><span>Release period</span><select value={period} disabled={busy} onChange={(event) => {
          setPeriod(event.target.value)
          setPreview(null)
        }}>{periods.map((value) => <option key={value} value={value}>{gradePublicationPeriodLabel(value)}</option>)}</select></label>
        <button className="button button--secondary" type="button" disabled={busy} onClick={() => void loadPreview()}>Check release readiness</button>
      </div>
      {preview ? <form className="admin-inline-form" onSubmit={(event) => {
        event.preventDefault()
        void submit('/grades/publications/publish/', {
          schedule: schedule.id, period, preview_revision: preview.preview_revision, publication_note: note.trim(),
        }, 'Grades published.')
      }}>
        <p><strong>{preview.student_count} students ready</strong>. {preview.active_revision ? `This will replace revision ${preview.active_revision}.` : 'This will create the first release.'}</p>
        {preview.active_revision && !preview.has_unpublished_changes ? <p>The saved grades match the current release.</p> : null}
        <p>Each student receives their own grade{preview.sample.categories.length ? ', category breakdown, and item scores' : ''}.</p>
        <label className="admin-field"><span>{preview.active_revision ? 'Revision note for students' : 'Optional note for students'}</span><textarea maxLength={450} required={Boolean(preview.active_revision)} value={note} onChange={(event) => setNote(event.target.value)} /></label>
        <button className="button button--primary" type="submit" disabled={busy}>Publish {gradePublicationPeriodLabel(period)} grades</button>
      </form> : null}
      {blockedStudents.length ? <ul>{blockedStudents.map((student) => <li key={student}>
        <Link to={`/admin/gradebook?schedule=${schedule.id}&period=${period === 'OVERALL' ? 'PRELIM' : period}&student=${student}`}>Review student {student}</Link>
      </li>)}</ul> : null}
    </div> : null}
    {status.data?.releases.length ? <ul>{status.data.releases.map((release) => <li key={release.id}>
      <strong>{gradePublicationPeriodLabel(release.period)} · Revision {release.revision}</strong>{' '}
      <span>{formatDateTime(release.published_at)} · {release.withdrawn_at ? 'Withdrawn' : 'Published'}</span>{' '}
      {release.publication_note ? <p>{release.publication_note}</p> : null}
      {release.withdrawal_reason ? <p>{release.withdrawal_reason}</p> : null}
      {status.data?.publishing_enabled && !release.withdrawn_at && withdrawId !== release.id ? <button type="button" disabled={busy} onClick={() => { setWithdrawId(release.id); setReason('') }}>Withdraw</button> : null}
      {withdrawId === release.id ? <form className="admin-inline-form" onSubmit={(event) => {
        event.preventDefault()
        void submit(`/grades/publications/${release.id}/withdraw/`, { reason: reason.trim() }, 'Release withdrawn.')
      }}>
        <label className="admin-field"><span>Withdrawal reason</span><input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} required /></label>
        <button type="submit" disabled={busy}>Confirm withdrawal</button>
        <button type="button" disabled={busy} onClick={() => setWithdrawId(null)}>Cancel</button>
      </form> : null}
    </li>)}</ul> : null}
    {message ? <p role="status">{message}</p> : null}
  </details>
}
