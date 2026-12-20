import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, MouseEvent, ReactNode } from 'react'
import { Link, Navigate, Route, Routes, useBlocker, useParams, useSearchParams } from 'react-router-dom'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, asArray } from '../../api'
import type { AuthedRequest, RouteData } from '../../app/types'
import type { ApiList, CursorPage, ScheduleStudent, StudentProfile, SubjectSchedule, User } from '../../types'
import { Page, PageHeader } from '../../components/ui'
import { Icon } from '../../components/Icon'
import { ManageStudentModulesDialog } from '../../components/admin/ManageStudentModulesDialog'
import { usePaginatedResource, useScopedWorkspace } from '../../queries/useScopedWorkspace'
import { queryKeys } from '../../queries/queryKeys'
import { HOUR_MS } from '../../queries/persistentCache'
import { BACKUP_JOB_STORAGE_KEY, DOWNLOADED_BACKUP_JOB_STORAGE_KEY } from '../../utils/backup'
import { fullRecordName } from '../../utils/student'
import { countReplacementCharacters, replacementCharacterWarning } from '../../utils/textFile'
import { toErrorMessage } from '../../utils/format'
import { StudentAcademicOverview } from './StudentAcademicOverview'
import './students.css'

type Props = { api: AuthedRequest; data: RouteData }
type FormState = { dirty: boolean; busy: boolean }
const GuardContext = createContext<(id: string, state: FormState | null) => void>(() => {})

function useFormGuard(dirty: boolean, busy: boolean) {
  const report = useContext(GuardContext)
  const id = useId()
  useEffect(() => { report(id, { dirty, busy }); return () => report(id, null) }, [report, id, dirty, busy])
}

function useDebounced(value: string) {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [value])
  return debounced
}

function StudentTabs({ label, tabs, value, onChange, id }: {
  label: string; tabs: string[]; value: string; onChange: (value: string) => void | boolean; id: string
}) {
  return <div className="students-tabs" role="tablist" aria-label={label}>
    {tabs.map((tab, index) => <button key={tab} id={`${id}-${index}`} type="button" role="tab"
      aria-controls={`${id}-panel`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
      onClick={() => onChange(tab)} onKeyDown={(event) => {
        const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
          : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null
        if (next === null) return
        event.preventDefault()
        if (onChange(tabs[next]) === false) return
        document.getElementById(`${id}-${next}`)?.focus()
      }}>{tab}</button>)}
  </div>
}

type DirectoryPosition = { scrollY: number; link: string }

export function AdminStudentsPage({ api, data }: Props) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const search = useDebounced(query)
  const positionRef = useRef<DirectoryPosition | null>(null)
  return <Routes>
    <Route index element={<StudentDirectory api={api} query={query} search={search} status={status}
      setQuery={setQuery} setStatus={setStatus} positionRef={positionRef} />} />
    <Route path=":studentId" element={<StudentWorkspacePage api={api} data={data} />} />
    <Route path="*" element={<Navigate replace to="/admin/students" />} />
  </Routes>
}

function StudentDirectory({ api, query, search, status, setQuery, setStatus, positionRef }: {
  api: AuthedRequest; query: string; search: string; status: string
  setQuery: (value: string) => void; setStatus: (value: string) => void
  positionRef: { current: DirectoryPosition | null }
}) {
  const [creating, setCreating] = useState(false)
  const queryClient = useQueryClient()
  const directory = useInfiniteQuery({
    queryKey: ['student-directory', search, status],
    staleTime: HOUR_MS,
    refetchOnWindowFocus: true,
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ pagination: 'cursor', limit: '30', search, status })
      if (pageParam) params.set('cursor', pageParam)
      return api<CursorPage<StudentProfile>>(`/accounts/students/?${params}`, { signal })
    },
    getNextPageParam: (page) => page.next ? new URL(page.next, window.location.origin).searchParams.get('cursor') ?? undefined : undefined,
  })
  const profiles = directory.data?.pages.flatMap((page) => page.results) ?? []
  useEffect(() => {
    if (directory.isPending || search !== query.trim()) return
    const frame = window.requestAnimationFrame(() => {
      const saved = positionRef.current
      if (!saved) return
      positionRef.current = null
      const link = document.querySelector<HTMLElement>(`[data-student-trigger="${saved.link}"]`)
      if (link) {
        link.focus({ preventScroll: true })
        window.scrollTo({ top: saved.scrollY, behavior: 'instant' })
      } else {
        document.querySelector<HTMLElement>('[aria-label="Search students"]')?.focus()
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [directory.isPending, positionRef, query, search])

  function rememberPosition(event: MouseEvent<HTMLAnchorElement>, link: string) {
    if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      positionRef.current = { scrollY: window.scrollY, link }
    }
  }
  const refreshStudents = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['student-directory'] }),
      queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] === 'resource' &&
        ['/accounts/', '/subjects/schedule-students/', '/modules/access/'].some((prefix) => String(query.queryKey[1]).startsWith(prefix)) }),
    ])
  }, [queryClient])

  return <div className="students-page"><Page>
    <PageHeader title="Students"
      actions={<button className="button button--primary" onClick={() => setCreating(true)} type="button"><Icon name="plus" />Add student</button>} />
    <section className="students-directory" aria-label="Student list">
      <div className="students-directory__toolbar">
        <label className="admin-search"><Icon name="search" /><input type="search" aria-label="Search students"
          placeholder="Search name or student number" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <label className="students-filter">Profile status<select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">All profiles</option><option value="active">Active profiles</option><option value="inactive">Inactive profiles</option>
        </select></label>
      </div>
      <div className="students-directory__caption"><strong>Student list</strong><span aria-live="polite">{profiles.length} students shown{directory.isFetching ? ' · Updating...' : ''}</span></div>
      {directory.isPending ? <p className="students-feedback" role="status">Loading students...</p> : null}
      {directory.isError ? <Feedback error={directory.error} retry={() => { void (directory.isFetchNextPageError ? directory.fetchNextPage() : directory.refetch()) }} /> : null}
      {profiles.length ? <table className="students-table"><thead><tr><th>Student</th><th>Student number</th><th>Email</th><th>Profile</th><th>Account</th><th><span className="students-sr-only">Actions</span></th></tr></thead>
        <tbody>{profiles.map((profile) => <tr key={profile.id}>
          <td data-label="Student"><StudentName profile={profile} /></td>
          <td data-label="Student number">{profile.student_number}</td>
          <td data-label="Email">{profile.user_detail?.email || 'Not provided'}</td>
          <td data-label="Profile"><ActivityBadge active={profile.is_active} /></td>
          <td data-label="Account">{profile.user_detail ? <ActivityBadge active={profile.user_detail.is_active} /> : 'Unavailable'}</td>
          <td data-label="Actions"><div className="students-row-actions">
            <Link className="button button--secondary button--compact" aria-label={`View ${profile.student_number}`}
              data-student-trigger={`${profile.id}-view`} onClick={(event) => rememberPosition(event, `${profile.id}-view`)}
              to={`/admin/students/${profile.id}`}>View student</Link>
            <Link className="button button--secondary button--compact" aria-label={`Grades for ${profile.student_number}`}
              data-student-trigger={`${profile.id}-grades`} onClick={(event) => rememberPosition(event, `${profile.id}-grades`)}
              to={`/admin/students/${profile.id}?tab=grades`}>Grades</Link>
          </div></td>
        </tr>)}</tbody></table> : !directory.isPending && !directory.isError ? <div className="students-feedback">
          <Icon name="users" /><h2>{search || status !== 'all' ? 'No matching students' : 'No students yet'}</h2>
          <p>{search || status !== 'all' ? 'Try another name, student number, or profile filter.' : 'Add your first student to start the list.'}</p>
          {search || status !== 'all' ? <button type="button" className="button button--secondary" onClick={() => { setQuery(''); setStatus('all') }}>Clear filters</button>
            : <button type="button" className="button button--primary" onClick={() => setCreating(true)}>Add student</button>}
        </div> : null}
      {directory.hasNextPage ? <div className="students-load-more"><button className="button button--secondary" type="button" disabled={directory.isFetching} onClick={() => void directory.fetchNextPage()}>{directory.isFetchingNextPage ? 'Loading...' : 'Load more'}</button></div> : null}
    </section>
    {creating ? <StudentDialog title="Add student" onClose={() => setCreating(false)}><CreateStudent api={api} onSaved={refreshStudents} /></StudentDialog> : null}
  </Page></div>
}

function StudentResources({ api, data, children }: { api: AuthedRequest; data: RouteData; children: (data: RouteData) => ReactNode }) {
  const resources = useScopedWorkspace(api, ['subjects', 'modules'], data.currentUser!, data.profile)
  if (resources.loading) return <p role="status" className="students-feedback">Loading tools...</p>
  if (resources.error) return <Feedback error={resources.error} retry={() => void resources.refresh()} />
  return children(resources)
}

function StudentName({ profile }: { profile: StudentProfile }) {
  const user = profile.user_detail
  const count = countReplacementCharacters(`${user?.first_name ?? ''}${user?.middle_name ?? ''}${user?.last_name ?? ''}`)
  return <div className="students-name"><strong>{user ? fullRecordName(user) : profile.student_number}</strong>
    {count ? <small className="name-correction-warning">Name needs correction.</small> : null}</div>
}

function ActivityBadge({ active }: { active: boolean }) {
  return <span className={`students-badge${active ? ' students-badge--active' : ''}`}>{active ? 'Active' : 'Inactive'}</span>
}

function Feedback({ error, retry }: { error: unknown; retry: () => void }) {
  return <div className="students-feedback" role="alert"><p>{typeof error === 'string' ? error : toErrorMessage(error)}</p><button className="button button--secondary" type="button" onClick={retry}>Retry</button></div>
}

function StudentDialog({ title, subtitle, children, onClose }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const states = useRef(new Map<string, FormState>())
  const [busy, setBusy] = useState(false)
  const report = useCallback((id: string, state: FormState | null) => {
    if (state) states.current.set(id, state)
    else states.current.delete(id)
    setBusy([...states.current.values()].some((form) => form.busy))
  }, [])
  const titleId = useId()
  const canLeave = useCallback(() => {
    const values = [...states.current.values()]
    if (values.some((state) => state.busy)) return false
    return !values.some((state) => state.dirty) || window.confirm('Discard unsaved changes?')
  }, [])
  useEffect(() => {
    const dialog = ref.current!
    const previousFocus = document.activeElement as HTMLElement | null
    const studentTrigger = previousFocus?.getAttribute('data-student-trigger')
    const previousOverflow = document.body.style.overflow
    dialog.showModal()
    document.body.style.overflow = 'hidden'
    const unload = (event: BeforeUnloadEvent) => {
      if ([...states.current.values()].some((state) => state.dirty || state.busy)) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', unload)
    return () => {
      dialog.close(); document.body.style.overflow = previousOverflow; window.removeEventListener('beforeunload', unload)
      window.requestAnimationFrame(() => {
        const target = studentTrigger ? document.querySelector<HTMLElement>(`[data-student-trigger="${studentTrigger}"]`) : previousFocus
        if (target?.isConnected) target.focus()
        else document.querySelector<HTMLElement>('[aria-label="Search students"]')?.focus()
      })
    }
  }, [])
  return <GuardContext.Provider value={report}><LeaveContext.Provider value={canLeave}>
    <dialog ref={ref} className="students-drawer" aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); if (canLeave()) onClose() }}>
      <header className="students-drawer__header"><div><h2 id={titleId}>{title}</h2>{subtitle ? <span>{subtitle}</span> : null}</div>
        <button type="button" className="icon-button" aria-label="Close student panel" disabled={busy} onClick={() => { if (canLeave()) onClose() }}><Icon name="close" /></button></header>
      <div className="students-drawer__body">{children}</div>
    </dialog>
  </LeaveContext.Provider></GuardContext.Provider>
}

const LeaveContext = createContext<() => boolean>(() => true)

function StudentWorkspacePage({ api, data }: Props) {
  const { studentId } = useParams()
  const [params] = useSearchParams()
  const initialTab = params.get('tab') === 'grades' ? 'Grades' : 'Overview'
  const path = `/accounts/students/${studentId}/`
  const detail = useQuery({ queryKey: queryKeys.resource(path), queryFn: ({ signal }) => api<StudentProfile>(path, { signal }), enabled: Boolean(studentId) })
  const queryClient = useQueryClient()
  const states = useRef(new Map<string, FormState>())
  const [hasChanges, setHasChanges] = useState(false)
  const report = useCallback((id: string, state: FormState | null) => {
    if (state) states.current.set(id, state); else states.current.delete(id)
    setHasChanges([...states.current.values()].some((value) => value.dirty || value.busy))
  }, [])
  const canLeave = useCallback(() => {
    const values = [...states.current.values()]
    if (values.some((value) => value.busy)) return false
    return !values.some((value) => value.dirty) || window.confirm('Discard unsaved changes?')
  }, [])
  const blocker = useBlocker(hasChanges)
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
  }, [studentId])
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    if (canLeave()) blocker.proceed(); else blocker.reset()
  }, [blocker, canLeave])
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => { if (hasChanges) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', unload)
    return () => window.removeEventListener('beforeunload', unload)
  }, [hasChanges])
  const refresh = async () => {
    await Promise.all([detail.refetch(), queryClient.invalidateQueries({ queryKey: ['student-directory'] })])
  }
  return <div className="students-page"><Page><PageHeader title="Student workspace" actions={<Link className="button button--secondary" to="/admin/students">Back to students</Link>} />
    {detail.isPending ? <p role="status">Loading student...</p> : detail.isError || !detail.data ? <Feedback error={detail.error ?? 'Student not found.'} retry={() => void detail.refetch()} /> :
      <GuardContext.Provider value={report}><LeaveContext.Provider value={canLeave}><StudentDetail key={`${studentId}-${initialTab}`} api={api} data={data} initial={detail.data} initialTab={initialTab} onSaved={refresh} /></LeaveContext.Provider></GuardContext.Provider>}
  </Page></div>
}

function StudentDetail({ api, data, initial, initialTab, onSaved }: { api: AuthedRequest; data: RouteData; initial: StudentProfile; initialTab: 'Overview' | 'Grades'; onSaved: () => Promise<void> }) {
  const [tab, setTab] = useState<string>(initialTab)
  const tabsId = useId()
  const canLeave = useContext(LeaveContext)
  const path = `/accounts/students/${initial.id}/`
  const detail = useQuery({ queryKey: queryKeys.resource(path), queryFn: ({ signal }) => api<StudentProfile>(path, { signal }) })
  const profile = detail.data ?? initial
  const user = profile.user_detail
  const queryClient = useQueryClient()
  async function saved(savedUser?: User, savedProfile?: StudentProfile) {
    queryClient.setQueryData(queryKeys.resource(path), savedProfile ?? { ...profile, user_detail: savedUser ?? user })
    await onSaved()
  }
  const tabs = ['Overview', 'Grades', 'Details', 'Enrollments', 'Modules', 'Attempts']
  const studentName = fullRecordName(user ?? null) || profile.student_number
  return <>
    <div className="students-identity"><div className="students-avatar"><Icon name="users" /></div><div><StudentName profile={profile} /><p>{profile.student_number}</p></div></div>
    <StudentTabs id={tabsId} label="Student detail sections" tabs={tabs} value={tab} onChange={(next) => { if (next !== tab && !canLeave()) return false; setTab(next) }} />
    <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tabs.indexOf(tab)}`}>
    {detail.isPending ? <p role="status">Loading student details...</p> : detail.isError && !detail.data ? <Feedback error={detail.error} retry={() => void detail.refetch()} /> : !user ? <p role="alert">Account details are unavailable.</p> : tab === 'Overview' || tab === 'Grades' ? <StudentAcademicOverview api={api} profile={profile} mode={tab} onNavigate={setTab} report={useFormGuard} canLeave={canLeave} /> : tab === 'Details' ? <div className="students-details">
      <StudentForm key={`account-${user.id}`} title="Account details" fields={accountFields} initial={accountDraft(user)} api={api} endpoint={`/accounts/users/${user.id}/`} method="PATCH"
        onSaved={(value) => saved(value as User)} success="Account details saved." />
      <StudentForm key={`profile-${profile.id}`} title="Student profile" fields={profileFields} initial={{ student_number: profile.student_number, is_active: profile.is_active }} api={api} endpoint={path} method="PATCH"
        description={`Changing the student number also changes the login username.${user.must_change_password ? ' This student still needs to change their password, so their temporary password will also become the new student number.' : ' Their existing password stays the same.'}`}
        onSaved={(value) => saved(undefined, value as StudentProfile)} success="Student profile saved." />
      {data.currentUser?.role === 'ADMIN' ? <StudentPasswordReset key={profile.student_number} api={api} profile={profile} onSaved={async () => { await onSaved(); await detail.refetch() }} /> : null}
    </div> : tab === 'Enrollments' ? <StudentEnrollments api={api} studentId={profile.user} onSaved={onSaved} />
      : tab === 'Modules' ? <StudentResources api={api} data={data}>{(resources) => <StudentModules api={api} data={resources} profile={profile} onSaved={onSaved} />}</StudentResources>
        : <div className="students-attempts">
          <StudentQuizSubmissionAccess api={api} studentId={profile.user} studentName={studentName} />
          {data.currentUser?.role === 'ADMIN' ? <StudentAttemptReset api={api} studentId={profile.user} studentName={studentName} /> : null}
        </div>}
    </div>
  </>
}

function StudentPasswordReset({ api, profile, onSaved }: { api: AuthedRequest; profile: StudentProfile; onSaved: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [studentNumber, setStudentNumber] = useState('')
  useFormGuard(false, busy)
  const name = fullRecordName(profile.user_detail ?? null) || profile.student_number
  async function resetPassword() {
    setBusy(true)
    setError('')
    try {
      const result = await api<{ student_number: string }>(`/accounts/students/${profile.id}/reset-password/`, { method: 'POST' })
      setStudentNumber(result.student_number)
      setConfirming(false)
      await onSaved()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  return <section className="students-password-reset" aria-label="Reset student password">
    <h3>Reset password</h3>
    {studentNumber ? <div role="status" className="students-password-reset__success">
      <p>Password reset. Current sessions have ended. The temporary password is the student’s current student number:</p>
      <strong>{studentNumber}</strong>
      <p>Give it to the student privately. They must create a new password at their next sign-in.</p>
    </div> : confirming ? <>
      <p>Reset {name}’s password to their current student number ({profile.student_number})? Their current sessions will end, and they must create a new password at their next sign-in.</p>
      <div className="students-password-reset__actions">
        <button type="button" className="button button--secondary" disabled={busy} onClick={() => { setConfirming(false); setError('') }}>Cancel</button>
        <button type="button" className="button button--primary" disabled={busy} onClick={() => void resetPassword()}>{busy ? 'Resetting...' : 'Confirm reset'}</button>
      </div>
    </> : <>
      <p>Set a temporary password using the student’s current student number. They will create a new password at sign-in.</p>
      <button type="button" className="button button--secondary" onClick={() => setConfirming(true)}>Reset password</button>
    </>}
    {error ? <p role="alert" className="students-password-reset__error">{error}</p> : null}
  </section>
}

function StudentModules({ api, data, profile, onSaved }: { api: AuthedRequest; data: RouteData; profile: StudentProfile; onSaved: () => Promise<void> }) {
  const report = useContext(GuardContext)
  const id = useId()
  const stateChanged = useCallback((state: FormState) => report(id, state), [id, report])
  useEffect(() => () => report(id, null), [id, report])
  return <ManageStudentModulesDialog api={api} data={data} embedded onClose={() => {}} studentId={profile.user}
    studentName={fullRecordName(profile.user_detail ?? null)} onFormStateChange={stateChanged} onSaved={onSaved} />
}

type QuizSubmissionAccess = { submissions_closed: boolean }

function StudentQuizSubmissionAccess({ api, studentId, studentName }: {
  api: AuthedRequest; studentId: number; studentName: string
}) {
  const queryClient = useQueryClient()
  const path = `/modules/quiz-submission-access/students/${studentId}/`
  const queryKey = ['student-quiz-submission-access', studentId]
  const access = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<QuizSubmissionAccess>(path, { signal }),
  })
  const update = useMutation({
    mutationFn: (submissionsClosed: boolean) => api<QuizSubmissionAccess>(path, {
      method: 'PATCH',
      body: JSON.stringify({ submissions_closed: submissionsClosed }),
    }),
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, saved)
    },
  })
  useFormGuard(false, update.isPending)

  function changeAccess(submissionsClosed: boolean) {
    const confirmation = submissionsClosed
      ? `Stop online quiz submissions for ${studentName}? This also blocks submissions for quizzes in progress.`
      : `Resume online quiz submissions for ${studentName}?`
    if (window.confirm(confirmation)) update.mutate(submissionsClosed)
  }

  const closed = access.data?.submissions_closed
  return <section className="student-quiz-submissions" aria-label="Quiz submissions">
    <h3>Quiz submissions</h3>
    <p>Applies to all online quizzes in classes and Personal Study.</p>
    {access.isPending ? <p role="status">Checking quiz submission access...</p> : null}
    {access.isError ? <div className="student-attempt-reset__feedback" role="alert">
      <p>{toErrorMessage(access.error)}</p>
      <button className="button button--secondary" type="button" onClick={() => void access.refetch()}>Retry</button>
    </div> : null}
    {!access.isError && closed !== undefined ? <>
      <p role="status">{closed ? 'Quiz submissions are stopped.' : 'Quiz submissions are allowed.'}</p>
      <button className={closed ? 'button button--secondary' : 'button button--danger'} disabled={update.isPending}
        type="button" onClick={() => changeAccess(!closed)}>
        {update.isPending ? 'Saving...' : closed ? 'Resume quiz submissions' : 'Stop quiz submissions'}
      </button>
    </> : null}
    {update.isError ? <p className="student-quiz-submissions__error" role="alert">{toErrorMessage(update.error)}</p> : null}
  </section>
}

type StudentAttemptResetSummary = {
  semester: { id: number; name: string }
  attempt_limit: number
  eligible_context_count: number
  paper_excluded_context_count: number
  already_reset_context_count: number
  history_preserved: boolean
  reset_context_count?: number
}

type BackupJob = {
  id: string
  job_type: string
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  finished_at: string | null
}

const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000

function StudentAttemptReset({ api, studentId, studentName }: {
  api: AuthedRequest
  studentId: number
  studentName: string
}) {
  const queryClient = useQueryClient()
  const [backupId] = useState(() => localStorage.getItem(BACKUP_JOB_STORAGE_KEY) ?? '')
  const [downloadedBackupId, setDownloadedBackupId] = useState(() => localStorage.getItem(DOWNLOADED_BACKUP_JOB_STORAGE_KEY) ?? '')
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [backupNow, setBackupNow] = useState<number | null>(null)
  const resetPath = `/modules/attempt-resets/students/${studentId}/`
  const preview = useQuery({
    queryKey: ['student-attempt-reset', studentId],
    queryFn: ({ signal }) => api<StudentAttemptResetSummary>(resetPath, { signal }),
    staleTime: 0,
  })
  const backup = useQuery({
    queryKey: ['full-backup', backupId],
    queryFn: ({ signal }) => api<BackupJob>(`/jobs/${backupId}/`, { signal }),
    enabled: Boolean(backupId),
    staleTime: 0,
    refetchInterval: (query) => ['PENDING', 'RUNNING'].includes(query.state.data?.status ?? '') ? 2000 : false,
  })
  useEffect(() => {
    if (!backupId) return
    const refreshNow = () => setBackupNow(Date.now())
    const initialRefresh = window.setTimeout(refreshNow, 0)
    const interval = window.setInterval(refreshNow, 60_000)
    return () => {
      window.clearTimeout(initialRefresh)
      window.clearInterval(interval)
    }
  }, [backupId])
  useFormGuard(false, applying)
  const finishedAt = backup.data?.finished_at ? Date.parse(backup.data.finished_at) : Number.NaN
  const backupReady = downloadedBackupId === backupId
    && backup.data?.job_type === 'BACKUP'
    && backup.data.status === 'SUCCEEDED'
    && Number.isFinite(finishedAt)
    && backupNow !== null
    && backupNow - finishedAt < BACKUP_MAX_AGE_MS

  async function applyReset() {
    const summary = preview.data
    if (!summary || !backupReady || !summary.eligible_context_count) return
    const confirmation = [
      `Grant ${summary.attempt_limit} fresh quiz attempts to ${studentName}?`,
      `This applies to ${summary.eligible_context_count} eligible quiz contexts in ${summary.semester.name}.`,
      summary.paper_excluded_context_count
        ? `${summary.paper_excluded_context_count} paper-final context(s) will stay unchanged.`
        : '',
      'Existing attempts, answers, scores, and history will be preserved.',
    ].filter(Boolean).join('\n\n')
    if (!window.confirm(confirmation)) return

    setError('')
    setMessage('')
    setApplying(true)
    try {
      const result = await api<StudentAttemptResetSummary>(resetPath, {
        method: 'POST',
        body: JSON.stringify({ confirm: true, backup_job_id: backupId }),
      })
      queryClient.setQueryData(['student-attempt-reset', studentId], result)
      await queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'resource'
          && String(query.queryKey[1]).startsWith('/modules/'),
      })
      setMessage(`Granted fresh attempts in ${result.reset_context_count ?? 0} quiz contexts. Existing history and scores were preserved.`)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409 && cause.message.toLowerCase().includes('backup')) {
        localStorage.removeItem(DOWNLOADED_BACKUP_JOB_STORAGE_KEY)
        setDownloadedBackupId('')
      }
      setError(toErrorMessage(cause))
    } finally {
      setApplying(false)
    }
  }

  return <section className="student-attempt-reset" aria-label="Reset student quiz attempts">
    <h3>Main Activity quiz attempts</h3>
    <p>Restore three fresh attempts for this student’s eligible published quizzes in the active semester. Previous submissions, answers, and scores remain in their history.</p>
    {preview.isPending ? <p role="status">Checking active-semester quiz contexts...</p> : null}
    {preview.isError ? <div className="student-attempt-reset__feedback" role="alert">
      <p>{toErrorMessage(preview.error)}</p>
      <button className="button button--secondary" type="button" onClick={() => void preview.refetch()}>Retry</button>
    </div> : null}
    {preview.data ? <>
      <div className="student-attempt-reset__summary" role="status">
        <strong>{preview.data.semester.name}</strong>
        <span>{preview.data.eligible_context_count} eligible quiz contexts</span>
        {preview.data.already_reset_context_count ? <span>{preview.data.already_reset_context_count} previously reset; another reset is allowed</span> : null}
        {preview.data.paper_excluded_context_count ? <span>{preview.data.paper_excluded_context_count} paper-final contexts excluded</span> : null}
      </div>
      {preview.data.eligible_context_count === 0 ? <p>No eligible active-semester quiz contexts are available for this student.</p> : null}
    </> : null}
    {!backupReady ? <p className="student-attempt-reset__backup">
      {backup.isPending && backupId
        ? 'Checking the saved full backup...'
        : 'Create and download a fresh full backup from the admin overview before resetting attempts.'}
    </p> : <p className="student-attempt-reset__backup" role="status">A recent downloaded full backup is ready.</p>}
    {backup.isError ? <p className="student-attempt-reset__error" role="alert">The saved backup could not be checked. Refresh this section after creating a fresh backup.</p> : null}
    {error ? <p className="student-attempt-reset__error" role="alert">{error}</p> : null}
    {message ? <p className="student-attempt-reset__success" role="status">{message}</p> : null}
    <button className="button button--primary" type="button" disabled={applying || !backupReady || !preview.data?.eligible_context_count} onClick={() => void applyReset()}>
      {applying ? 'Resetting attempts...' : 'Reset attempts'}
    </button>
  </section>
}

type Draft = Record<string, string | boolean>
type Field = { name: string; label: string; type?: 'email' | 'checkbox'; maxLength?: number; required?: boolean; personName?: boolean }
const nameFields: Field[] = [
  { name: 'first_name', label: 'First name', maxLength: 150, personName: true },
  { name: 'middle_name', label: 'Middle name (optional)', maxLength: 150, personName: true },
  { name: 'last_name', label: 'Last name', maxLength: 150, personName: true },
  { name: 'email', label: 'Email', type: 'email' },
]
const accountFields: Field[] = [...nameFields, { name: 'is_active', label: 'Account active (can sign in)', type: 'checkbox' }]
const profileFields: Field[] = [{ name: 'student_number', label: 'Student number', maxLength: 30, required: true }, { name: 'is_active', label: 'Profile active', type: 'checkbox' }]
function accountDraft(user: User): Draft { return { first_name: user.first_name, middle_name: user.middle_name ?? '', last_name: user.last_name, email: user.email, is_active: user.is_active } }

function StudentForm({ title, description, fields, initial, api, endpoint, method, onSaved, success, submitLabel }: {
  title: string; description?: string; fields: Field[]; initial: Draft; api: AuthedRequest; endpoint: string; method: 'PATCH' | 'POST';
  onSaved: (value: unknown) => Promise<void>; success: string; submitLabel?: string
}) {
  const [draft, setDraft] = useState(initial)
  const [baseline, setBaseline] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [message, setMessage] = useState('')
  const id = useId()
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
  useFormGuard(dirty, busy)
  const nameErrors = Object.fromEntries(fields.filter((field) => field.personName).map((field) => {
    const count = countReplacementCharacters(String(draft[field.name] ?? ''))
    return [field.name, count ? replacementCharacterWarning(count) : '']
  }))
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || Object.values(nameErrors).some(Boolean)) return
    setBusy(true); setErrors({}); setMessage('')
    try {
      const value = await api<Record<string, unknown>>(endpoint, { method, body: JSON.stringify(draft) })
      const saved = Object.fromEntries(Object.entries(draft).map(([key, old]) => [key,
        typeof value[key] === 'string' || typeof value[key] === 'boolean' ? value[key] as string | boolean : old]))
      setDraft(saved); setBaseline(saved)
      await onSaved(value)
      setMessage(success)
    } catch (error) {
      const nextErrors = fieldErrors(error)
      setErrors(nextErrors)
      setMessage(fields.some((field) => nextErrors[field.name]) ? 'Please correct the highlighted fields.' : toErrorMessage(error))
    }
    finally { setBusy(false) }
  }
  return <form className="students-form" onSubmit={submit} aria-label={title}>
    <div><h3>{title}</h3>{description ? <p>{description}</p> : null}</div>
    <div className="students-form__fields">{fields.map((field) => {
      const error = nameErrors[field.name] || errors[field.name]
      return <label className={field.type === 'checkbox' ? 'admin-check' : 'admin-field'} key={field.name}>
        {field.type !== 'checkbox' ? <span>{field.label}</span> : null}
        <input type={field.type ?? 'text'} aria-label={field.label} disabled={busy} required={field.required} maxLength={field.maxLength}
          aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-${field.name}` : undefined}
          checked={field.type === 'checkbox' ? Boolean(draft[field.name]) : undefined}
          value={field.type === 'checkbox' ? undefined : String(draft[field.name] ?? '')}
          onChange={(e) => { setDraft((current) => ({ ...current, [field.name]: field.type === 'checkbox' ? e.target.checked : e.target.value })); setErrors((current) => ({ ...current, [field.name]: '' })); setMessage('') }} />
        {field.type === 'checkbox' ? <span>{field.label}</span> : null}
        {error ? <small id={`${id}-${field.name}`} className="student-create-field-error">{error}</small> : null}
      </label>
    })}</div>
    {message ? <p role="status" className="admin-message">{message}</p> : null}
    <div className="students-form__footer"><button className="button button--primary" type="submit" disabled={busy || Object.values(nameErrors).some(Boolean) || (method === 'PATCH' && !dirty)}>{busy ? 'Saving...' : submitLabel ?? 'Save changes'}</button>
      {dirty ? <small>Unsaved changes</small> : null}</div>
  </form>
}

function fieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || !error.data || typeof error.data !== 'object') return {}
  return Object.fromEntries(Object.entries(error.data).map(([key, value]) => [key, Array.isArray(value) ? value.join(' ') : String(value)]))
}

function CreateStudent({ api, onSaved }: { api: AuthedRequest; onSaved: () => Promise<void> }) {
  const [created, setCreated] = useState<StudentProfile | null>(null)
  if (created) return <div className="students-created" role="status"><div className="students-avatar"><Icon name="check" /></div><h3>Student account created</h3><StudentName profile={created} />
    <p>The initial username and password are the student number.</p><dl><dt>Username and temporary password</dt><dd>{created.student_number}</dd></dl><p>The student must create a secure password after their first sign-in.</p>
    <button className="button button--secondary" type="button" onClick={() => setCreated(null)}>Add another student</button></div>
  return <StudentForm title="New student" description="Create a student account. The student can set a secure password after their first sign-in."
    fields={[profileFields[0], ...nameFields]} initial={{ first_name: '', middle_name: '', last_name: '', email: '', student_number: '', is_active: true }}
    api={api} endpoint="/accounts/students/" method="POST" success="Student account created." submitLabel="Create student"
    onSaved={async (value) => { setCreated(value as StudentProfile); await onSaved() }} />
}

function StudentEnrollments({ api, studentId, onSaved }: { api: AuthedRequest; studentId: number; onSaved: () => Promise<void> }) {
  const query = usePaginatedResource<ScheduleStudent>(api, `/subjects/schedule-students/?student=${studentId}`)
  const [editing, setEditing] = useState<ScheduleStudent | null>(null)
  const [schedule, setSchedule] = useState('')
  const [search, setSearch] = useState('')
  const debounced = useDebounced(search)
  const schedules = useQuery({ queryKey: ['student-schedule-options', debounced], queryFn: ({ signal }) => api<ApiList<SubjectSchedule>>(`/subjects/subject-schedules/?status=active&limit=20&search=${encodeURIComponent(debounced)}`, { signal }) })
  const [active, setActive] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const dirty = schedule !== (editing ? String(editing.schedule) : '') || active !== (editing?.is_active ?? true)
  useFormGuard(dirty, busy)
  function reset() { setEditing(null); setSchedule(''); setActive(true); setSearch('') }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true); setMessage('')
    try {
      await api(`/subjects/schedule-students/${editing ? `${editing.id}/` : ''}`, { method: editing ? 'PATCH' : 'POST', body: JSON.stringify({ student: studentId, schedule: Number(schedule), is_active: active }) })
      reset(); await query.refetch(); await onSaved(); setMessage('Enrollment saved.')
    } catch (error) { setMessage(Object.values(fieldErrors(error)).join(' ') || toErrorMessage(error)) } finally { setBusy(false) }
  }
  const options = asArray(schedules.data ?? []).filter((option) =>
    !query.data?.some((enrollment) => enrollment.schedule === option.id && enrollment.id !== editing?.id))
  const formRef = useRef<HTMLFormElement>(null)
  return <div className="students-details">
    {query.isPending ? <p role="status">Loading enrollments...</p> : query.isError ? <Feedback error={query.error} retry={() => void query.refetch()} /> : <section className="students-enrollments" aria-label="Student enrollments">
      <h3>Class enrollments</h3>{query.data?.length ? query.data.map((enrollment) => <article key={enrollment.id}><div><strong>{enrollment.subject_code}</strong><p>{enrollment.schedule_display} · {enrollment.term_name}</p><ActivityBadge active={enrollment.is_active} /></div>
        <button type="button" className="button button--secondary" disabled={busy} onClick={() => {
          if (dirty && !window.confirm('Discard unsaved enrollment changes?')) return
          setEditing(enrollment); setSchedule(String(enrollment.schedule)); setActive(enrollment.is_active); setMessage('')
          formRef.current?.scrollIntoView({ block: 'start' }); formRef.current?.querySelector('input')?.focus()
        }}>Edit enrollment</button></article>) : <p>No class enrollments yet.</p>}
    </section>}
    <form className="students-form" ref={formRef} onSubmit={save} aria-label="Enrollment details"><h3>{editing ? 'Edit enrollment' : 'Add enrollment'}</h3>
      <label className="admin-field"><span>Search class schedules</span><input type="search" disabled={busy} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Subject, section, or room" /></label>
      {schedules.isError ? <Feedback error={schedules.error} retry={() => void schedules.refetch()} /> : null}
      <label className="admin-field"><span>Class schedule</span><select aria-label="Class schedule" required disabled={busy} value={schedule} onChange={(e) => setSchedule(e.target.value)}><option value="">{schedules.isFetching ? 'Loading schedules...' : 'Select a class schedule'}</option>
        {schedule && !options.some((option) => String(option.id) === schedule) ? <option value={schedule}>{editing?.schedule_display ?? `Selected schedule #${schedule}`}</option> : null}
        {options.map((option) => <option key={option.id} value={option.id}>{option.subject_code} {option.section} · {option.term_name} · {option.days}</option>)}</select></label>
      <label className="admin-check"><input type="checkbox" disabled={busy} checked={active} onChange={(e) => setActive(e.target.checked)} />Enrollment active</label>
      {message ? <p role="status" className="admin-message">{message}</p> : null}
      <div className="students-form__footer"><button className="button button--primary" type="submit" disabled={busy || !schedule || (Boolean(editing) && !dirty)}>{busy ? 'Saving...' : 'Save enrollment'}</button>
        {editing ? <button className="button button--secondary" type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm('Discard unsaved enrollment changes?')) reset() }}>Cancel edit</button> : null}</div>
    </form>
  </div>
}
