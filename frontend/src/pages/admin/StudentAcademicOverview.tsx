import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { AuthedRequest } from '../../app/types'
import type {
  AttendanceRecord, AttendanceSession, FinalGrade, GradeCategory, GradeItem, ModuleAccess, ModuleProgress,
  PeriodGrade, ScheduleStudent, StudentGradeItemScore, StudentProfile,
} from '../../types'
import { usePaginatedResource } from '../../queries/useScopedWorkspace'
import { toErrorMessage } from '../../utils/format'
import { gradePublicationPeriodLabel, gradingPeriods } from '../../utils/grades'
import { GradebookStudentDetails } from './GradebookStudentDetails'
import { StudentScoreEditor } from './StudentScoreEditor'

export type StudentClassGrades = {
  grade_categories: GradeCategory[]
  grade_items: GradeItem[]
  grade_item_scores: StudentGradeItemScore[]
  period_grades: PeriodGrade[]
  final_grades: FinalGrade[]
}

type Attendance = {
  attendance_sessions: Pick<AttendanceSession, 'id' | 'date' | 'title'>[]
  attendance_records: AttendanceRecord[]
}

type Props = {
  api: AuthedRequest
  profile: StudentProfile
  mode: 'Overview' | 'Grades'
  onNavigate: (tab: string) => void
  report: (dirty: boolean, busy: boolean) => void
  canLeave: () => boolean
}

export function StudentAcademicOverview({ api, profile, mode, onNavigate, report, canLeave }: Props) {
  const enrollments = usePaginatedResource<ScheduleStudent>(api, `/subjects/schedule-students/?student=${profile.user}`)
  const [scheduleId, setScheduleId] = useState('')
  const selected = enrollments.data?.find((row) => String(row.schedule) === scheduleId)
    ?? enrollments.data?.find((row) => row.is_active && row.schedule_is_active)
    ?? enrollments.data?.[0]
  const schedule = selected?.schedule
  const editable = Boolean(selected?.is_active && selected.schedule_is_active)
  const client = useQueryClient()
  const grades = useQuery({
    queryKey: ['student-academic-grades', schedule, profile.user],
    enabled: Boolean(schedule),
    gcTime: 0,
    queryFn: ({ signal }) => api<StudentClassGrades>(
      `/subjects/subject-schedules/${schedule}/workspace/?section=grades&student=${profile.user}`, { signal },
    ),
  })

  async function afterSave() {
    await Promise.all([
      grades.refetch(),
      client.invalidateQueries({ queryKey: ['class-workspace', schedule, 'grades'] }),
      client.invalidateQueries({ queryKey: ['teacher-gradebook'] }),
      client.invalidateQueries({ queryKey: ['teacher-grades-overview'] }),
      client.invalidateQueries({ queryKey: ['class-roster-grades', schedule] }),
    ])
  }

  return <div className="students-details students-academic">
    {mode === 'Overview' ? <OverviewFacts api={api} profile={profile} onNavigate={onNavigate} /> : null}
    <section className="students-form students-class">
      <div>
        <span className="students-kicker">Class record</span>
        <h2>Class {mode === 'Grades' ? 'grades' : 'overview'}</h2>
      </div>
      {enrollments.isError ? <p role="alert">{toErrorMessage(enrollments.error)} <button type="button" onClick={() => void enrollments.refetch()}>Retry classes</button></p> : null}
      {enrollments.isPending ? <p role="status">Loading classes…</p> : null}
      {!enrollments.isPending && !enrollments.isError && !selected ? <p>No class enrollments yet.</p> : null}
      {selected && schedule ? <>
        <label className="admin-field"><span>Class and term</span>
          <select value={schedule} onChange={(event) => { if (canLeave()) setScheduleId(event.target.value) }}>
            {enrollments.data?.map((row) => <option key={row.id} value={row.schedule}>
              {row.schedule_display}{!row.is_active || !row.schedule_is_active ? ' (inactive)' : ''}
            </option>)}
          </select>
        </label>
        {!editable ? <p>Historical enrollment · read-only</p> : null}
        {grades.isError ? <div role="alert">
          <p>{grades.data ? 'Could not refresh grades. Your current view and edits are preserved.' : toErrorMessage(grades.error)}</p>
          <button type="button" className="button button--secondary" onClick={() => void grades.refetch()}>Retry grades</button>
        </div> : null}
        {grades.isPending ? <p role="status">Loading grades…</p> : null}
        {grades.data ? <>
          <StudentGradeSummary data={grades.data} />
          <GradebookStudentDetails key={schedule} api={api} schedule={schedule} student={profile.user} />
          {mode === 'Grades' ? <StudentScoreEditor key={schedule} api={api} data={grades.data} schedule={schedule}
            student={profile.user} editable={editable} report={report}
            refresh={() => grades.refetch({ throwOnError: true })} afterSave={afterSave} /> : null}
        </> : null}
        {mode === 'Overview' ? <StudentAttendance api={api} schedule={schedule} student={profile.user} /> : null}
      </> : null}
    </section>
  </div>
}

function StudentGradeSummary({ data }: { data: StudentClassGrades }) {
  const overall = data.final_grades[0]
  const periods = gradingPeriods.map((key) => ({
    key,
    label: gradePublicationPeriodLabel(key),
    grade: data.period_grades.find((row) => row.grading_period === key),
  }))
  const unresolved = periods.filter(({ grade }) => !grade || grade.completion_status !== 'COMPLETE')
  const overallStatus = overall?.completion_status ?? 'PENDING'

  return <section className="students-grade-summary" aria-label="Grade summary">
    <div className="students-grade-summary__overall">
      <span>Overall grade</span>
      <strong>{overall?.final_grade ?? completionLabel(overallStatus)}</strong>
      {overall?.final_grade && overallStatus === 'COMPLETE' ? <span>Complete</span> : null}
      {overall?.withheld_reason ? <small>{overall.withheld_reason}</small> : overallStatus === 'PENDING' && unresolved.length
        ? <small>Still needed: {unresolved.map(({ label }) => label).join(', ')}.</small> : null}
    </div>
    <dl className="students-grade-summary__periods">
      {periods.map(({ key, label, grade }) => {
        const status = grade?.completion_status ?? 'PENDING'
        return <div key={key}>
          <dt>{label}</dt>
          <dd>
            {status === 'COMPLETE' && grade?.raw_score != null ? <strong>{grade.raw_score}</strong> : null}
            <span className="students-grade-status" data-status={status}>{completionLabel(status)}</span>
            {status === 'PENDING' && grade?.withheld_reason ? <small>{grade.withheld_reason}</small> : null}
            {status === 'PENDING' && !grade ? <small>No period grade recorded.</small> : null}
          </dd>
        </div>
      })}
    </dl>
  </section>
}

function completionLabel(status: PeriodGrade['completion_status']) {
  if (status === 'COMPLETE') return 'Complete'
  if (status === 'NOT_APPLICABLE') return 'Not applicable'
  return 'Pending'
}

function OverviewFacts({ api, profile, onNavigate }: Pick<Props, 'api' | 'profile' | 'onNavigate'>) {
  const modules = usePaginatedResource<ModuleAccess>(api, `/modules/access/?student=${profile.user}`)
  const progress = usePaginatedResource<ModuleProgress>(api, `/modules/progress/?student=${profile.user}`)
  const account = profile.user_detail

  return <section className="students-form students-overview">
    <div><span className="students-kicker">Student record</span><h2>At a glance</h2></div>
    <div className="students-overview__facts">
      <div><span>Profile</span><strong>{profile.is_active ? 'Active' : 'Inactive'}</strong></div>
      <div><span>Account</span><strong>{account ? (account.is_active ? 'Active' : 'Inactive') : 'Unavailable'}</strong></div>
      <div><span>Module access</span><strong>{modules.isPending ? 'Loading…' : modules.isError ? 'Unavailable' : `${modules.data?.filter((row) => row.is_available).length ?? 0} available`}</strong></div>
      <div><span>Completed module records</span><strong>{progress.isPending ? 'Loading…' : progress.isError ? 'Unavailable' : progress.data?.filter((row) => row.completed_at).length ?? 0}</strong></div>
    </div>
    {modules.isError || progress.isError ? <p role="alert">Could not load module activity. <button type="button" onClick={() => { void modules.refetch(); void progress.refetch() }}>Retry</button></p> : null}
    <div className="students-academic__actions">
      <button type="button" className="button button--secondary" onClick={() => onNavigate('Grades')}>View grades and scores</button>
      <button type="button" className="button button--secondary" onClick={() => onNavigate('Enrollments')}>Manage enrollments</button>
      <button type="button" className="button button--secondary" onClick={() => onNavigate('Modules')}>Manage modules</button>
      <button type="button" className="button button--secondary" onClick={() => onNavigate('Details')}>Account and profile</button>
    </div>
  </section>
}

function StudentAttendance({ api, schedule, student }: { api: AuthedRequest; schedule: number; student: number }) {
  const attendance = useQuery({
    queryKey: ['student-academic-attendance', schedule, student],
    gcTime: 0,
    queryFn: ({ signal }) => api<Attendance>(
      `/subjects/subject-schedules/${schedule}/workspace/?section=attendance&student=${student}`, { signal },
    ),
  })
  const sessions = new Map(attendance.data?.attendance_sessions.map((row) => [row.id, row]))
  return <section className="students-attendance">
    <h3>Attendance</h3>
    {attendance.isPending ? <p role="status">Loading attendance…</p>
      : attendance.isError ? <p role="alert">{toErrorMessage(attendance.error)} <button type="button" onClick={() => void attendance.refetch()}>Retry</button></p>
      : attendance.data?.attendance_records.length ? <ul>{attendance.data.attendance_records.map((record) => {
        const session = sessions.get(record.session)
        return <li key={record.id}>
          <span>{session?.date ?? 'Session'}{session?.title ? ` · ${session.title}` : ''}</span>
          <strong>{record.status.toLowerCase()}</strong>
        </li>
      })}</ul> : <p>No attendance recorded for this class.</p>}
  </section>
}
