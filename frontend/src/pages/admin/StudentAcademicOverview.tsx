import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import type { AuthedRequest } from '../../app/types'
import type { AttendanceRecord, AttendanceSession, FinalGrade, GradeCategory, GradeItem, ModuleAccess, ModuleProgress, PeriodGrade, ScheduleStudent, StudentGradeItemScore, StudentProfile } from '../../types'
import { usePaginatedResource } from '../../queries/useScopedWorkspace'
import { toErrorMessage } from '../../utils/format'
import { GradebookStudentDetails } from './GradebookStudentDetails'

type Grades = { grade_categories: GradeCategory[]; grade_items: GradeItem[]; grade_item_scores: StudentGradeItemScore[]; period_grades: PeriodGrade[]; final_grades: FinalGrade[] }
type Attendance = { attendance_sessions: AttendanceSession[]; attendance_records: AttendanceRecord[] }
type Props = { api: AuthedRequest; profile: StudentProfile; mode: 'Overview' | 'Grades'; onNavigate: (tab: string) => void; report: (dirty: boolean, busy: boolean) => void }

export function StudentAcademicOverview({ api, profile, mode, onNavigate, report: useGuard }: Props) {
  const enrollments = usePaginatedResource<ScheduleStudent>(api, `/subjects/schedule-students/?student=${profile.user}`)
  const modules = usePaginatedResource<ModuleAccess>(api, `/modules/access/?student=${profile.user}`)
  const progress = usePaginatedResource<ModuleProgress>(api, `/modules/progress/?student=${profile.user}`)
  const [scheduleId, setScheduleId] = useState('')
  const [draft, setDraft] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const selected = enrollments.data?.find((row) => String(row.schedule) === scheduleId) ?? enrollments.data?.find((row) => row.is_active && row.schedule_is_active) ?? enrollments.data?.[0]
  const schedule = selected?.schedule
  const editable = Boolean(selected?.is_active && selected.schedule_is_active)
  const dirty = Object.keys(draft).length > 0
  useGuard(dirty, busy)
  const client = useQueryClient()
  const grades = useQuery({ queryKey: ['student-academic-grades', schedule, profile.user], enabled: Boolean(schedule), gcTime: 0, staleTime: 0,
    queryFn: ({ signal }) => api<Grades>(`/subjects/subject-schedules/${schedule}/workspace/?section=grades&student=${profile.user}`, { signal }) })
  const attendance = useQuery({ queryKey: ['student-academic-attendance', schedule, profile.user], enabled: Boolean(schedule) && mode === 'Overview', gcTime: 0,
    queryFn: ({ signal }) => api<Attendance>(`/subjects/subject-schedules/${schedule}/workspace/?section=attendance&student=${profile.user}`, { signal }) })
  function selectSchedule(value: string) {
    if (busy || (dirty && !window.confirm('Discard unsaved score changes?'))) return
    setDraft({}); setMessage(''); setScheduleId(value)
  }
  async function save() {
    if (!grades.data || !editable || busy) return
    const changes = Object.entries(draft).flatMap(([id, raw]) => {
      const item = grades.data!.grade_items.find((row) => row.id === Number(id))!
      const score = grades.data!.grade_item_scores.find((row) => row.grade_item === item.id)
      if (!raw.trim() && !score) return []
      return [{ grade_item: item.id, student: profile.user, operation: raw.trim() ? 'upsert' : 'delete', raw_score: raw, remarks: score?.remarks ?? '', score_revision: score?.computed_at ?? null, item_revision: item.updated_at }]
    })
    if (!changes.length) { setDraft({}); setMessage('No scores changed.'); return }
    setBusy(true); setMessage('')
    try {
      await api('/grades/item-scores/batch/', { method: 'POST', body: JSON.stringify({ changes }) })
      setDraft({}); setMessage('Scores saved.')
      await Promise.all([grades.refetch(), client.invalidateQueries({ queryKey: ['class-workspace', schedule, 'grades'] }), client.invalidateQueries({ queryKey: ['teacher-gradebook'] }), client.invalidateQueries({ queryKey: ['teacher-grades-overview'] })])
    } catch (error) { setMessage(toErrorMessage(error)) } finally { setBusy(false) }
  }
  const data = grades.data
  return <div className="students-details students-academic">
    {mode === 'Overview' ? <section className="students-form"><h3>Student overview</h3><p>Profile: {profile.is_active ? 'Active' : 'Inactive'} · Account: {profile.user_detail?.is_active ? 'Active' : 'Inactive'}</p>
      {modules.isPending || progress.isPending ? <p role="status">Loading module activity...</p> : modules.isError || progress.isError ? <p role="alert">Could not load module activity. <button type="button" onClick={() => { void modules.refetch(); void progress.refetch() }}>Retry</button></p> : <p>Modules: {modules.data?.filter((row) => row.is_available).length ?? 0} available · {progress.data?.filter((row) => row.completed_at).length ?? 0} completed learning contexts</p>}
      <div className="students-academic__actions"><button type="button" className="button button--secondary" onClick={() => onNavigate('Grades')}>View grades and scores</button><button type="button" className="button button--secondary" onClick={() => onNavigate('Enrollments')}>Manage enrollments</button><button type="button" className="button button--secondary" onClick={() => onNavigate('Modules')}>Manage modules</button><button type="button" className="button button--secondary" onClick={() => onNavigate('Details')}>Account and profile</button></div></section> : null}
    <section className="students-form"><h3>Class {mode === 'Grades' ? 'grades' : 'overview'}</h3>
      {enrollments.isPending ? <p role="status">Loading classes...</p> : enrollments.isError ? <p role="alert">{toErrorMessage(enrollments.error)} <button type="button" onClick={() => void enrollments.refetch()}>Retry</button></p> : !enrollments.data?.length ? <p>No class enrollments yet.</p> : <>
        <label className="admin-field"><span>Class and term</span><select value={selected?.schedule ?? ''} onChange={(event) => selectSchedule(event.target.value)}>{enrollments.data.map((row) => <option key={row.id} value={row.schedule}>{row.term_name} · {row.subject_code} · {row.schedule_display} {!row.is_active || !row.schedule_is_active ? '(inactive)' : ''}</option>)}</select></label>
        {!editable ? <p>Historical enrollment · read-only</p> : null}
        {grades.isPending ? <p role="status">Loading grades...</p> : grades.isError ? <p role="alert">{toErrorMessage(grades.error)} <button type="button" onClick={() => void grades.refetch()}>Retry</button></p> : data ? <>
          <p><strong>Overall grade: {data.final_grades[0]?.final_grade ?? 'Pending'}</strong>{data.final_grades[0]?.withheld_reason ? ` · ${data.final_grades[0].withheld_reason}` : ''}</p>
          <p>{data.period_grades.length ? data.period_grades.map((grade) => `${grade.grading_period}: ${grade.raw_score ?? grade.completion_status}`).join(' · ') : 'No period grades calculated yet.'}</p>
          {schedule ? <GradebookStudentDetails api={api} schedule={schedule} student={profile.user} /> : null}
          {mode === 'Grades' ? <><h3>Scores</h3>{data.grade_categories.map((category) => {
            const items = data.grade_items.filter((item) => item.grade_category === category.id)
            return items.length ? <section key={category.id}><h4>{category.grading_period} · {category.name}</h4>{items.map((item) => {
              const score = data.grade_item_scores.find((row) => row.grade_item === item.id)
              const canEdit = editable && item.source_type === 'MANUAL' && score?.status !== 'EXCUSED' && score?.origin !== 'OVERRIDE'
              return <div className="students-academic__item" key={item.id}><div><strong>{item.title}</strong><small>{item.source_type.replace('_', ' ')} · {item.points_possible} points {score?.status === 'EXCUSED' ? '· Excused' : ''}</small></div>{canEdit ? <label className="admin-field"><span>Score for {item.title}</span><input type="number" min="0" max={item.points_possible} step="0.01" disabled={busy} value={draft[item.id] ?? score?.raw_score ?? ''} onChange={(event) => setDraft((current) => ({ ...current, [item.id]: event.target.value }))} /></label> : <span>{score?.raw_score ?? 'Pending'}</span>}{editable ? <Link to={`/admin/gradebook?schedule=${schedule}&student=${profile.user}&period=${category.grading_period}&category=${category.id}&item=${item.id}`}>Open score workflow</Link> : null}</div>
            })}</section> : null
          })}{dirty ? <div className="students-academic__actions"><button type="button" className="button button--primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving...' : 'Save scores'}</button><button type="button" className="button button--secondary" disabled={busy} onClick={() => setDraft({})}>Discard changes</button></div> : null}{message ? <p role="status">{message}</p> : null}</> : null}
        </> : null}
        {mode === 'Overview' ? <section><h4>Attendance</h4>{attendance.isPending ? <p role="status">Loading attendance...</p> : attendance.isError ? <p role="alert">{toErrorMessage(attendance.error)} <button type="button" onClick={() => void attendance.refetch()}>Retry</button></p> : <p>{attendance.data?.attendance_records.length ? attendance.data.attendance_records.map((record) => { const session = attendance.data?.attendance_sessions.find((row) => row.id === record.session); return `${session?.date ?? 'Session'}: ${record.status}` }).join(' · ') : 'No attendance recorded.'}</p>}</section> : null}
      </>}
    </section>
  </div>
}
