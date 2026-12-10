import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useBlocker, useSearchParams } from 'react-router-dom'
import type { AuthedRequest, RouteData } from '../../app/types'
import { ApiError } from '../../api'
import { Icon } from '../../components/Icon'
import { Page, PageHeader, SectionHeading } from '../../components/ui'
import type {
  GradeItem,
  GradeItemSourceType,
  ApiPage,
  TeacherGradebookPage,
  ModuleActivityAttempt,
  PaperActivityScoreBatchRequest,
  PaperActivityScoreBatchResult,
} from '../../types'
import { displayScore, numeric, toErrorMessage } from '../../utils/format'
import { GradebookReleasePanel } from './GradebookReleasePanel'
import { GradebookClassPicker } from './GradebookClassPicker'
import { GradebookHistoryPanel } from './GradebookHistoryPanel'
import { GradebookActionDialog, GradebookNavigationDialog, type GradebookAction } from './GradebookActionDialog'
import { GradebookStudentDetails } from './GradebookStudentDetails'

const periods = ['PRELIM', 'MIDTERM', 'PREFINAL', 'FINAL'] as const
const sourceTypes: { label: string; value: GradeItemSourceType }[] = [
  { label: 'Manual', value: 'MANUAL' },
  { label: 'Module activity', value: 'MODULE_ACTIVITY' },
  { label: 'Attendance', value: 'ATTENDANCE' },
]

type ScoreCellDraft = {
  rawScore: string
  remarks: string
  originalScore: string | null
  scoreRevision: string | null
  itemRevision: string
}
type ScoreDraft = Record<string, ScoreCellDraft>
const scoreBatchLimit = 500
type GradebookViewMode = 'ITEM' | 'MATRIX'
type RosterStatus = 'PENDING' | 'ONLINE' | 'REVIEW' | 'PAPER' | 'MANUAL' | 'ATTENDANCE' | 'EXCUSED' | 'OVERRIDDEN'
type RosterFilter = RosterStatus | 'ALL' | 'COMPLETE'
const itemStatuses: RosterStatus[] = ['PENDING', 'REVIEW', 'ONLINE', 'PAPER', 'MANUAL', 'ATTENDANCE', 'EXCUSED', 'OVERRIDDEN']
const rosterFilters: RosterFilter[] = ['ALL', ...itemStatuses, 'COMPLETE']
export type GradebookPaginationState = {
  count: number
  totalCount: number
  loaded: number
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  isRefreshing: boolean
  isChangingRoster: boolean
  refreshError?: string
  statusCounts?: Record<RosterStatus, number>
  rowStatuses: Record<number, string>
  setup?: TeacherGradebookPage['setup']
  period?: TeacherGradebookPage['period']
  loadMore: () => Promise<void>
  retry: () => Promise<void>
}
type PaperScoreTarget = {
  attemptId: number | null
  item: GradeItem
  notice?: string
  student: number
  studentName: string
}

export function AdminGradebookPage({
  api,
  data,
  pagination,
  refresh,
}: {
  api: AuthedRequest
  data: RouteData
  pagination?: GradebookPaginationState
  refresh: () => Promise<void>
}) {
  const [searchParams, setSearchParams] = useSearchParams()
  const scheduleId = searchParams.get('schedule') ?? data.schedules[0]?.id.toString() ?? ''
  const focusedStudentId = searchParams.get('student') ?? ''
  function updateSelection(values: Record<string, string | null>, replace = false) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      Object.entries(values).forEach(([key, value]) => setUrlValue(next, key, value))
      return next
    }, { replace })
  }
  const selectedSchedule = data.schedules.find((schedule) => schedule.id === Number(scheduleId)) ?? null
  const requestedPeriod = searchParams.get('period')?.toUpperCase() as typeof periods[number] | undefined
  const period = requestedPeriod && periods.includes(requestedPeriod) ? requestedPeriod : pagination?.period ?? 'PRELIM'
  const categories = data.gradeCategories.filter(
    (category) =>
      selectedSchedule &&
      category.subject === selectedSchedule.subject &&
      category.grading_period === period,
  )
  const categoryId = searchParams.get('category') ?? ''
  const selectedCategory =
    categories.find((category) => category.id === Number(categoryId)) ?? categories[0] ?? null
  const items = data.gradeItems
    .filter((item) =>
      selectedCategory &&
      item.grade_category === selectedCategory.id &&
      item.schedule === selectedSchedule?.id,
    )
    .sort((left, right) => left.order - right.order || left.id - right.id)
  const itemId = searchParams.get('item') ?? ''
  const selectedItem = items.find((item) => item.id === Number(itemId)) ?? items[0] ?? null
  const roster = data.enrollments.filter(
    (enrollment) => selectedSchedule && enrollment.schedule === selectedSchedule.id && enrollment.is_active,
  )
  const focusedStudent = focusedStudentId
    ? roster.find((enrollment) => enrollment.student === Number(focusedStudentId)) ?? null
    : null
  const studentQuery = searchParams.get('q') ?? ''
  const setStudentQuery = (value: string) => updateSelection({ q: value }, true)
  const requestedFilter = searchParams.get('filter')?.toUpperCase() as RosterFilter
  const rosterFilter = rosterFilters.includes(requestedFilter) ? requestedFilter : 'ALL'
  const setRosterFilter = (filter: RosterFilter) => updateSelection({ filter: filter === 'ALL' ? null : filter })
  const viewMode: GradebookViewMode = searchParams.get('view') === 'matrix' ? 'MATRIX' : 'ITEM'
  const setViewMode = (mode: GradebookViewMode) => updateSelection({ view: mode === 'MATRIX' ? 'matrix' : null, filter: null })
  const [message, setMessage] = useState('')
  const [scoreAction, setScoreAction] = useState<GradebookAction | null>(null)
  const [saveInProgress, setSaving] = useState(false)
  const readOnly = selectedSchedule?.is_active === false
  const saving = saveInProgress || readOnly
  const [editingItemId, setEditingItemId] = useState<number | null>(null)
  const [editItemDraft, setEditItemDraft] = useState({
    order: '0',
    points: '100.00',
    title: '',
  })
  const [itemDraft, setItemDraft] = useState({
    order: '0',
    points: '100.00',
    sourceId: '',
    sourceType: 'MANUAL' as GradeItemSourceType,
    title: '',
  })
  const [sourceQuery, setSourceQuery] = useState('')
  const debouncedSourceQuery = useDebouncedValue(sourceQuery, 300)
  const [scoreDraft, setScoreDraft] = useState<ScoreDraft>({})
  const [scoreIssues, setScoreIssues] = useState<Record<string, string>>({})
  const [conflicts, setConflicts] = useState(false)
  const restoreCellFocus = useRef<string | null>(null)
  const [paperScoreTarget, setPaperScoreTarget] = useState<PaperScoreTarget | null>(null)
  const [paperScoreMode, setPaperScoreMode] = useState(false)
  const [paperScoreDrafts, setPaperScoreDrafts] = useState<Record<string, string>>({})
  const [confirmPaperScoreDiscard, setConfirmPaperScoreDiscard] = useState(false)

  const sourceOptionQuery = useQuery({
    enabled: Boolean(selectedSchedule && itemDraft.sourceType !== 'MANUAL'),
    queryKey: ['grade-source-options', selectedSchedule?.id, itemDraft.sourceType, debouncedSourceQuery],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        schedule: String(selectedSchedule?.id ?? ''),
        type: itemDraft.sourceType,
        limit: '20',
      })
      if (debouncedSourceQuery.trim()) params.set('search', debouncedSourceQuery.trim())
      return api<ApiPage<{ value: number; label: string; points: string | number }>>(`/grades/source-options/?${params.toString()}`, { signal })
    },
    staleTime: 30_000,
  })
  const sourceOptions = (sourceOptionQuery.data?.results ?? []).map((option) => ({
    ...option,
    value: String(option.value),
  }))
  const visibleRoster = pagination?.isChangingRoster ? [] : roster
  useEffect(() => {
    if (!restoreCellFocus.current || pagination?.isChangingRoster) return
    const cell = document.querySelector<HTMLInputElement>(`input[data-score-cell="${restoreCellFocus.current}"]`)
    if (cell) {
      cell.focus()
      restoreCellFocus.current = null
    }
  }, [data.enrollments, itemId, pagination?.isChangingRoster])
  const scoresByCell = useMemo(() => new Map(
    data.gradeItemScores.map((score) => [scoreDraftKey(score.grade_item, score.student), score]),
  ), [data.gradeItemScores])
  const statusCounts = pagination?.statusCounts ?? getRosterStatusCounts(data, selectedItem, roster)
  const selectedActivity = data.activities.find(
    (activity) => activity.id === selectedItem?.module_activity,
  ) ?? null
  const supportsPaperScores = Boolean(
    selectedActivity?.activity_type === 'INTERACTIVE' && selectedActivity.lesson,
  )
  const hasPaperScoreDrafts = selectedItem
    ? Object.keys(paperScoreDrafts).some((key) => key.startsWith(`paper:${selectedItem.id}:`))
    : false
  const scoreDraftKeys = Object.keys(scoreDraft)
  const scoreDraftCount = scoreDraftKeys.length
  const itemDraftCount = scoreDraftKeys.filter((key) => key.startsWith(`${selectedItem?.id}:`)).length
  const visibleStudentIds = new Set(visibleRoster.map((row) => row.student))
  const hiddenDraftCount = scoreDraftKeys.filter((key) => {
    const [item, student] = key.split(':').map(Number)
    return !visibleStudentIds.has(student) || (viewMode === 'ITEM' && item !== selectedItem?.id)
  }).length
  const hasUnsavedScores = scoreDraftCount > 0 || Object.values(paperScoreDrafts).some((value) => value.trim())
  const navigation = useBlocker(({ currentLocation, nextLocation }) => {
    if (!hasUnsavedScores) return false
    if (currentLocation.pathname !== nextLocation.pathname) return true
    const current = new URLSearchParams(currentLocation.search)
    const next = new URLSearchParams(nextLocation.search)
    return ['schedule', 'period', 'category'].some((key) => current.get(key) !== next.get(key))
  })

  useEffect(() => {
    if (!hasUnsavedScores) return
    const warnAboutUnsavedScores = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warnAboutUnsavedScores)
    return () => window.removeEventListener('beforeunload', warnAboutUnsavedScores)
  }, [hasUnsavedScores])

  function discardScores() {
    setScoreDraft({})
    setScoreIssues({})
    setConflicts(false)
    setPaperScoreDrafts({})
    setPaperScoreMode(false)
  }

  function togglePaperScoreMode() {
    if (!paperScoreMode) {
      setPaperScoreMode(true)
    } else if (hasPaperScoreDrafts) {
      setConfirmPaperScoreDiscard(true)
    } else {
      setPaperScoreMode(false)
    }
  }

  function discardPaperScoreDrafts() {
    if (selectedItem) {
      setPaperScoreDrafts((current) => Object.fromEntries(
        Object.entries(current).filter(([key]) => !key.startsWith(`paper:${selectedItem.id}:`)),
      ))
    }
    setConfirmPaperScoreDiscard(false)
    setPaperScoreMode(false)
  }

  async function createItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (!selectedCategory) {
      return
    }

    setSaving(true)
    setMessage('')

    try {
      const sourcePayload = getSourcePayload(itemDraft.sourceType, itemDraft.sourceId)
      const source = sourceOptions.find((option) => option.value === itemDraft.sourceId)

      const item = await api<GradeItem>('/grades/items/', {
        body: JSON.stringify({
          ...sourcePayload,
          grade_category: selectedCategory.id,
          schedule: selectedSchedule?.id,
          order: Number(itemDraft.order || 0),
          points_possible: itemDraft.sourceType === 'MANUAL' ? itemDraft.points : source?.points ?? itemDraft.points,
          source_type: itemDraft.sourceType,
          title: itemDraft.sourceType === 'MANUAL' ? itemDraft.title : source?.label ?? itemDraft.title,
        }),
        method: 'POST',
      })

      updateSelection({ item: String(item.id) })
      setItemDraft({
        order: String(Number(itemDraft.order || 0) + 1),
        points: '100.00',
        sourceId: '',
        sourceType: itemDraft.sourceType,
        title: '',
      })
      setMessage('Grade item created.')
      await refresh()
    } catch (caughtError) {
      setMessage(toErrorMessage(caughtError))
    } finally {
      setSaving(false)
    }
  }

  function editScore(key: string, draft: ScoreCellDraft) {
    if (!(key in scoreDraft) && scoreDraftCount >= scoreBatchLimit) {
      setMessage('Save the current 500 changes before editing more scores.')
      return
    }
    setScoreDraft((current) => ({ ...current, [key]: draft }))
  }

  function applyMatrixPaste(drafts: ScoreDraft) {
    if (new Set([...scoreDraftKeys, ...Object.keys(drafts)]).size > scoreBatchLimit) {
      setMessage('Applying this paste would exceed 500 pending changes. Save existing changes first.')
      return false
    }
    setScoreDraft((current) => ({ ...current, ...drafts }))
    return true
  }

  function editPaperScore(key: string, value: string) {
    const itemPrefix = key.split(':')[1]
    const existingKeys = Object.keys(paperScoreDrafts)
    if (!(key in paperScoreDrafts) && existingKeys.filter((entry) => entry.startsWith(`paper:${itemPrefix}:`)).length >= scoreBatchLimit) {
      setMessage('Save existing paper scores for this item before entering more.')
      return
    }
    setPaperScoreDrafts((current) => ({ ...current, [key]: value }))
  }

  async function exportGrades() {
    if (!selectedSchedule) return
    try {
      const params = new URLSearchParams()
      if (!readOnly) params.set('status', 'active')
      if (studentQuery.trim()) params.set('search', studentQuery.trim())
      if (focusedStudentId) params.set('student', focusedStudentId)
      const file = await api<Blob>(`/subjects/subject-schedules/${selectedSchedule.id}/detailed-grades-csv/?${params}`)
      const url = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = url
      link.download = `${selectedSchedule.subject_code}-${selectedSchedule.section || 'class'}-detailed-grades.csv`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      setMessage(toErrorMessage(error))
    }
  }

  async function saveScores() {
    if (!selectedItem) {
      return
    }

    await saveScoreCells([selectedItem])
  }

  async function savePaperScoreBatch(item = selectedItem, refreshAfter = true) {
    if (!item) return false
    const prefix = `paper:${item.id}:`
    const rows = Object.entries(paperScoreDrafts).flatMap(([key, score]) =>
      key.startsWith(prefix) && score.trim() ? [{ student: Number(key.slice(prefix.length)), score }] : [],
    )
    if (!rows.length) {
      setMessage('Enter at least one paper score before saving.')
      return false
    }
    const payload: PaperActivityScoreBatchRequest = {
      grade_item: item.id,
      scores: rows,
    }
    setSaving(true)
    setMessage('')
    try {
      const result = await api<PaperActivityScoreBatchResult>(
        '/modules/activity-attempts/paper-scores/',
        { method: 'POST', body: JSON.stringify(payload) },
      )
      setPaperScoreDrafts((current) => {
        const next = { ...current }
        rows.forEach((row) => delete next[paperScoreDraftKey(item.id, row.student)])
        return next
      })
      setMessage(
        `Paper scores saved: ${result.created_count} new, ${result.updated_count} corrected.`,
      )
      if (refreshAfter) void refresh()
      return true
    } catch (error) {
      setMessage(`No paper scores were changed. ${toErrorMessage(error)}`)
      return false
    } finally {
      setSaving(false)
    }
  }

  function excuseScore(item: GradeItem, student: number) {
    setScoreAction({
      title: 'Excuse this item', description: 'The score will be excluded from earned and possible points.',
      button: 'Excuse item', reasonLimit: 160,
      execute: (_, reason) => submitScoreAction('/grades/item-scores/excuse/', 'Student excused from this item.', { grade_item: item.id, student, reason }),
    })
  }

  function overrideScore(scoreId: number, maximum: string) {
    setScoreAction({
      title: 'Override linked score', description: 'This manual value will remain in effect until you clear the override.',
      button: 'Save override', maximum, reasonLimit: 240,
      execute: (rawScore, reason) => submitScoreAction(`/grades/item-scores/${scoreId}/override/`, 'Automatic score overridden.', { raw_score: rawScore, reason }),
    })
  }

  function clearOverride(scoreId: number) {
    setScoreAction({
      title: 'Clear score override', description: 'The gradebook will restore a score from linked work if one exists. The item will otherwise return to pending.',
      button: 'Clear override',
      execute: () => submitScoreAction(`/grades/item-scores/${scoreId}/clear-override/`, 'Override cleared and the source checked.'),
    })
  }

  async function submitScoreAction(path: string, success: string, changes?: Record<string, string | number>) {
    setSaving(true)
    try {
      await api(path, { method: 'POST', body: changes ? JSON.stringify(changes) : undefined })
      setMessage(success)
      void refresh()
      return true
    } catch (error) {
      setMessage(toErrorMessage(error))
      return false
    } finally {
      setSaving(false)
    }
  }

  async function resyncItem(item: GradeItem) {
    setSaving(true)
    try {
      await api(`/grades/items/${item.id}/resync/`, { method: 'POST' })
      setMessage('Linked scores resynchronized.')
      await refresh()
    } catch (error) {
      setMessage(toErrorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  async function saveMatrixScores() {
    await saveScoreCells(items)
  }

  async function saveScoreCells(scoreItems: GradeItem[]) {
    const itemIds = new Set(scoreItems.map((item) => item.id))
    const drafts = Object.entries(scoreDraft).filter(([key]) => itemIds.has(Number(key.split(':')[0])))
    if (!drafts.length) return true

    const changes = drafts.flatMap(([key, draft]) => {
      const [item, student] = key.split(':').map(Number)
      const revisions = { grade_item: item, student, score_revision: draft.scoreRevision, item_revision: draft.itemRevision }
      if (draft.rawScore.trim() === '') {
        return draft.originalScore !== null ? [{ ...revisions, operation: 'delete' }] : []
      }
      return [{ ...revisions, operation: 'upsert', raw_score: draft.rawScore, remarks: draft.remarks }]
    })
    setSaving(true)
    setMessage('')
    setScoreIssues({})
    setConflicts(false)
    try {
      const result = changes.length
        ? await api<{ updated_count: number; deleted_count: number }>('/grades/item-scores/batch/', {
          body: JSON.stringify({ changes }), method: 'POST',
        })
        : { updated_count: 0, deleted_count: 0 }
      const savedCount = result.updated_count + result.deleted_count
      setScoreDraft((current) => {
        const next = { ...current }
        for (const [key, draft] of drafts) {
          if (next[key] === draft) delete next[key]
        }
        return next
      })
      setMessage(savedCount ? `${savedCount} score change${savedCount === 1 ? '' : 's'} saved.` : 'No scores changed.')
      void refresh()
      return true
    } catch (error) {
      const errors = getScoreIssues(error, changes)
      setScoreIssues(errors)
      setConflicts(error instanceof ApiError && error.status === 409)
      setMessage(Object.keys(errors).length ? 'Review the indicated scores. This batch is still pending.' : toErrorMessage(error))
      return false
    } finally {
      setSaving(false)
    }
  }

  function reviewScore(key: string) {
    const cell = document.querySelector<HTMLInputElement>(`input[data-score-cell="${key}"]`)
    if (cell) {
      cell.focus()
      return
    }
    restoreCellFocus.current = key
    const [item, student] = key.split(':')
    updateSelection({ item, student, q: null, filter: null, view: null })
  }

  async function saveBeforeLeaving() {
    if (!await saveScoreCells(items)) return
    const paperItems = new Set(Object.entries(paperScoreDrafts)
      .filter(([, value]) => value.trim()).map(([key]) => Number(key.split(':')[1])))
    for (const item of items) {
      if (paperItems.has(item.id) && !await savePaperScoreBatch(item, false)) return
    }
    discardScores()
    if (navigation.state === 'blocked') navigation.proceed()
  }

  function deleteItem(item: GradeItem) {
    if (scoreDraftKeys.some((key) => key.startsWith(`${item.id}:`)) || Object.keys(paperScoreDrafts).some((key) => key.startsWith(`paper:${item.id}:`))) {
      setMessage('Save or discard the pending edits for this item before deleting it.')
      return
    }
    const count = item.saved_score_count ?? 0
    setScoreAction({
      title: 'Delete grade item',
      description: `${item.title} has ${count} saved ${count === 1 ? 'score' : 'scores'}. Deleting the item removes those scores and recalculates affected grades.`,
      button: 'Delete item', execute: () => removeItem(item),
    })
  }

  async function removeItem(item: GradeItem) {
    setSaving(true)
    setMessage('')

    try {
      await api(`/grades/items/${item.id}/`, { method: 'DELETE' })
      updateSelection({ item: null })
      setMessage('Grade item deleted.')
      await refresh()
      return true
    } catch (caughtError) {
      setMessage(toErrorMessage(caughtError))
      return false
    } finally {
      setSaving(false)
    }
  }

  function startEditingItem(item: GradeItem) {
    setEditingItemId(item.id)
    setEditItemDraft({
      order: String(item.order),
      points: item.points_possible,
      title: item.title,
    })
    setMessage('')
  }

  function cancelEditingItem() {
    setEditingItemId(null)
    setEditItemDraft({
      order: '0',
      points: '100.00',
      title: '',
    })
  }

  async function updateItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    const item = items.find((candidate) => candidate.id === editingItemId)

    if (!item) {
      return
    }

    setSaving(true)
    setMessage('')

    try {
      await api(`/grades/items/${item.id}/`, {
        body: JSON.stringify({
          order: Number(editItemDraft.order || 0),
          points_possible: item.source_type === 'MANUAL'
            ? editItemDraft.points
            : item.points_possible,
          title: editItemDraft.title,
        }),
        method: 'PATCH',
      })
      setMessage('Grade item updated.')
      cancelEditingItem()
      await refresh()
    } catch (caughtError) {
      setMessage(toErrorMessage(caughtError))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Grades"
        title="Gradebook"
        description="Create grade items, link source work, and record item scores for a class roster."
      />
      {navigation.state === 'blocked' ? <GradebookNavigationDialog
        stay={() => navigation.reset()}
        discard={() => { discardScores(); navigation.proceed() }}
        save={() => void saveBeforeLeaving()}
        saving={saving} canSave={Boolean(items.length)} message={message}
      /> : null}

      <GradebookClassPicker api={api} select={(schedule) => updateSelection({ schedule: String(schedule.id), category: null, item: null, filter: null, student: null, q: null })} />
      {selectedSchedule ? <GradebookReleasePanel api={api} key={selectedSchedule.id} schedule={selectedSchedule} /> : null}
      {readOnly ? <p className="admin-message" role="status">This class is archived. You can view and export its recorded grades.</p> : null}
      <section className="gradebook-workspace section-block">
        <SectionHeading
          subtitle={selectedSchedule ? `${selectedSchedule.subject_code} ${selectedSchedule.section || ''}` : 'Select a class'}
          title="Score Entry"
          action={selectedSchedule ? <button className="button button--secondary button--compact" type="button" onClick={() => void exportGrades()}>Download working grades CSV</button> : null}
        />

        {pagination?.refreshError ? <div className="admin-message" role="alert">
          {pagination.refreshError}{' '}
          <button onClick={() => void pagination.retry()} type="button">Retry loading grades</button>
        </div> : null}
        {pagination?.isChangingRoster ? <p className="admin-message" role="status">Updating the roster…</p> : null}
        {pagination?.setup && selectedSchedule && !pagination.isChangingRoster && (
          numeric(pagination.setup.category_weight) !== 100 || pagination.setup.categories_without_required_items.length > 0
        ) ? <div className="admin-message">
          <strong>{periodLabel(period)} setup needs attention</strong>
          {numeric(pagination.setup.category_weight) !== 100 ? <p>Category weights total {pagination.setup.category_weight}%. <Link to="/admin/grades?view=setup&dataset=categories">Open grading setup</Link></p> : null}
          {pagination.setup.categories_without_required_items.length ? <p>Required items still needed in {pagination.setup.categories_without_required_items.map((category) => <button key={category.id} type="button" onClick={() => updateSelection({ category: String(category.id), item: null })}>{category.name}</button>)}</p> : null}
        </div> : null}
        <div className="gradebook-controls">
          <label className="admin-field">
            <span>Class</span>
            <select
              onChange={(event) => updateSelection({ schedule: event.target.value, student: null, category: null, item: null, filter: null, q: null })}
              value={selectedSchedule?.id ?? ''}
            >
              {data.schedules.map((schedule) => (
                <option key={schedule.id} value={schedule.id}>
                  {schedule.subject_code} {schedule.section || ''} {schedule.term_name}
                </option>
              ))}
            </select>
          </label>
          <label className="admin-field">
            <span>Period</span>
            <select onChange={(event) => updateSelection({ period: event.target.value, category: null, item: null })} value={period}>
              {periods.map((item) => (
                <option key={item} value={item}>{periodLabel(item)}</option>
              ))}
            </select>
          </label>
          <label className="admin-field">
            <span>Category</span>
            <select onChange={(event) => updateSelection({ category: event.target.value, item: null })} value={selectedCategory?.id ?? ''}>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name} ({numeric(category.weight).toFixed(2)}%)
                </option>
              ))}
            </select>
          </label>
          <label className="admin-field">
            <span>Student</span>
            <select
              onChange={(event) => updateSelection({ student: event.target.value })}
              value={focusedStudent?.student ?? ''}
            >
              <option value="">Full roster</option>
              {roster.map((enrollment) => (
                <option key={enrollment.id} value={enrollment.student}>
                  {enrollment.student_name} {enrollment.student_number}
                </option>
              ))}
            </select>
          </label>
        </div>

        {focusedStudent ? (
          <div className="gradebook-focus-banner">
            <div>
              <strong>{focusedStudent.student_name}</strong>
              <span>{focusedStudent.student_number} - focused score entry</span>
            </div>
            <button
              className="button button--secondary button--compact"
              onClick={() => updateSelection({ student: null })}
              type="button"
            >
              <Icon name="users" />
              <span>Show roster</span>
            </button>
          </div>
        ) : null}

        {focusedStudent && selectedSchedule ? <GradebookStudentDetails api={api} schedule={selectedSchedule.id} student={focusedStudent.student} /> : null}
        {!selectedSchedule ? <p className="admin-empty-line">No classes are available yet.</p> : null}
        {itemId && selectedSchedule && !pagination?.isChangingRoster && !pagination?.refreshError && selectedItem?.id !== Number(itemId) ? (
          <p className="admin-message" role="status">The linked item is unavailable in this class and period. Select an item to continue.</p>
        ) : null}
        {selectedSchedule && !categories.length && !pagination?.isChangingRoster && !pagination?.refreshError ? (
          <p className="admin-empty-line">No grade categories are configured for this class and period yet.</p>
        ) : null}

        {selectedCategory ? (
          <div className="gradebook-grid">
            <div
              className="gradebook-panel"
              onKeyDown={(event) => {
                if (paperScoreMode && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  void savePaperScoreBatch()
                }
              }}
            >
              <SectionHeading
                subtitle={`${items.length} item${items.length === 1 ? '' : 's'}`}
                title="Grade Items"
              />
              <form className="gradebook-item-form" onSubmit={createItem}>
                <label className="admin-field">
                  <span>Source</span>
                  <select
                    onChange={(event) =>
                      setItemDraft((current) => ({
                        ...current,
                        sourceId: '',
                        sourceType: event.target.value as GradeItemSourceType,
                      }))
                    }
                    value={itemDraft.sourceType}
                  >
                    {sourceTypes.map((source) => (
                      <option key={source.value} value={source.value}>{source.label}</option>
                    ))}
                  </select>
                </label>
                {itemDraft.sourceType === 'MANUAL' ? (
                  <label className="admin-field">
                    <span>Title</span>
                    <input
                      onChange={(event) => setItemDraft((current) => ({ ...current, title: event.target.value }))}
                      required
                      value={itemDraft.title}
                    />
                  </label>
                ) : (
                  <>
                    <label className="admin-field">
                      <span>Find source</span>
                      <input onChange={(event) => setSourceQuery(event.target.value)} placeholder="Search available sources" type="search" value={sourceQuery} />
                    </label>
                    <label className="admin-field">
                      <span>Source item</span>
                      <select
                        disabled={sourceOptionQuery.isPending}
                        onChange={(event) => setItemDraft((current) => ({ ...current, sourceId: event.target.value }))}
                        required
                        value={itemDraft.sourceId}
                      >
                        <option value="">{sourceOptionQuery.isPending ? 'Loading sources…' : 'Select'}</option>
                        {sourceOptions.map((source) => (
                          <option key={source.value} value={source.value}>
                            {source.label} ({numeric(source.points).toFixed(2)} pts)
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                <label className="admin-field">
                  <span>Points</span>
                  <input
                    disabled={itemDraft.sourceType !== 'MANUAL'}
                    onChange={(event) => setItemDraft((current) => ({ ...current, points: event.target.value }))}
                    required
                    type="number"
                    value={itemDraft.points}
                  />
                </label>
                <label className="admin-field">
                  <span>Order</span>
                  <input
                    onChange={(event) => setItemDraft((current) => ({ ...current, order: event.target.value }))}
                    type="number"
                    value={itemDraft.order}
                  />
                </label>
                <button className="button button--primary" disabled={saving} type="submit">
                  <Icon name="plus" />
                  <span>Create item</span>
                </button>
              </form>

              <div className="gradebook-item-list">
                {items.map((item) => (
                  <div
                    className={selectedItem?.id === item.id ? 'gradebook-item active' : 'gradebook-item'}
                    key={item.id}
                  >
                    <button
                      className="gradebook-item__select"
                      onClick={() => updateSelection({ item: String(item.id) })}
                      type="button"
                    >
                      <span>
                        <strong>{item.source_title || item.title}</strong>
                        <small>{sourceTypeLabel(item.source_type)} - {numeric(item.points_possible).toFixed(2)} pts</small>
                      </span>
                    </button>
                    <button
                      className="icon-button"
                      onClick={() => startEditingItem(item)}
                      title="Edit grade item"
                      type="button"
                    >
                      <Icon name="edit" />
                    </button>
                  </div>
                ))}
                {!items.length ? <p className="admin-empty-line">No grade items yet.</p> : null}
              </div>

              {editingItemId ? (
                <form className="gradebook-edit-form" onSubmit={updateItem}>
                  <div className="admin-form__header">
                    <strong>Edit grade item</strong>
                    <button
                      className="button button--ghost button--compact"
                      onClick={cancelEditingItem}
                      type="button"
                    >
                      <Icon name="close" />
                      <span>Cancel</span>
                    </button>
                  </div>
                  <label className="admin-field">
                    <span>Title</span>
                    <input
                      onChange={(event) =>
                        setEditItemDraft((current) => ({
                          ...current,
                          title: event.target.value,
                        }))
                      }
                      required
                      value={editItemDraft.title}
                    />
                  </label>
                  <label className="admin-field">
                    <span>Points</span>
                    <input
                      disabled={items.find((item) => item.id === editingItemId)?.source_type !== 'MANUAL'}
                      onChange={(event) =>
                        setEditItemDraft((current) => ({
                          ...current,
                          points: event.target.value,
                        }))
                      }
                      required
                      type="number"
                      value={editItemDraft.points}
                    />
                  </label>
                  <label className="admin-field">
                    <span>Order</span>
                    <input
                      onChange={(event) =>
                        setEditItemDraft((current) => ({
                          ...current,
                          order: event.target.value,
                        }))
                      }
                      type="number"
                      value={editItemDraft.order}
                    />
                  </label>
                  {items.find((item) => item.id === editingItemId)?.source_type !== 'MANUAL' ? (
                    <p className="admin-message">
                      Points for source-linked items follow the original activity or attendance item.
                    </p>
                  ) : null}
                  <button className="button button--primary" disabled={saving} type="submit">
                    <Icon name="save" />
                    <span>{saving ? 'Saving...' : 'Save item'}</span>
                  </button>
                </form>
              ) : null}
            </div>

            <div className="gradebook-panel">
              <SectionHeading
                action={selectedItem ? (
                  <div className="admin-actions">
                    {selectedItem.source_type !== 'MANUAL' ? (
                      <button className="button button--secondary" disabled={saving} onClick={() => resyncItem(selectedItem)} type="button">
                        <span>Resync</span>
                      </button>
                    ) : null}
                    <button
                      className="button button--secondary roster-remove-button"
                      disabled={saving}
                      onClick={() => void deleteItem(selectedItem)}
                      type="button"
                    >
                      <Icon name="trash" />
                      <span>Remove item</span>
                    </button>
                  </div>
                ) : null}
                subtitle={selectedItem ? `${numeric(selectedItem.points_possible).toFixed(2)} points possible` : 'Select or create an item'}
                title={selectedItem ? selectedItem.source_title || selectedItem.title : 'Scores'}
              />

              <div className="segmented-control gradebook-view-toggle">
                <button
                  className={viewMode === 'ITEM' ? 'active' : ''}
                  onClick={() => setViewMode('ITEM')}
                  type="button"
                >
                  Single item
                </button>
                <button
                  className={viewMode === 'MATRIX' ? 'active' : ''}
                  onClick={() => setViewMode('MATRIX')}
                  type="button"
                >
                  Category grid
                </button>
              </div>

              {scoreDraftCount ? (
                <div className="gradebook-unsaved-banner" role="status">
                  <Icon name="warning" />
                  <span><strong>{scoreDraftCount} unsaved score edit{scoreDraftCount === 1 ? '' : 's'}</strong>{hiddenDraftCount ? `${hiddenDraftCount} outside the current view. ` : ''}Save before switching class, period, or category.</span>
                  <button className="button button--secondary button--compact" disabled={saving} type="button" onClick={() => setScoreAction({
                    title: 'Discard pending score edits', description: 'Scores already saved will stay in the gradebook.', button: 'Discard edits',
                    execute: async () => { setScoreDraft({}); setScoreIssues({}); return true },
                  })}>Discard score edits</button>
                </div>
              ) : null}
              {Object.keys(scoreIssues).length ? <div className="admin-message" role="alert">
                <ul>{Object.entries(scoreIssues).map(([key, error]) => <li key={key}>
                  {error}{' '}<button type="button" onClick={() => reviewScore(key)}>Review score</button>
                </li>)}</ul>
                {conflicts ? <button type="button" onClick={() => {
                  setScoreDraft((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !(key in scoreIssues))))
                  setScoreIssues({})
                  setConflicts(false)
                  void refresh()
                }}>Use saved values for conflicting scores</button> : null}
              </div> : null}

              {viewMode === 'ITEM' && selectedItem ? (
                <>
                  <div className="gradebook-status-summary" aria-label="Submission summary">
                    {itemStatuses.filter((status) => statusCounts[status] > 0 || rosterFilter === status).map((status) => (
                      <button
                        className={rosterFilter === status ? 'gradebook-status-card active' : 'gradebook-status-card'}
                        key={status}
                        onClick={() => setRosterFilter(rosterFilter === status ? 'ALL' : status)}
                        type="button"
                      >
                        <strong>{statusCounts[status]}</strong>
                        <span>{rosterFilterLabel(status)}</span>
                      </button>
                    ))}
                  </div>
                  <div className="gradebook-score-tools">
                    <label className="admin-search gradebook-student-search">
                      <Icon name="search" />
                      <input
                        disabled={Boolean(focusedStudent)}
                        onChange={(event) => setStudentQuery(event.target.value)}
                        placeholder="Search student or student number"
                        type="search"
                        value={studentQuery}
                      />
                    </label>
                    <div className="gradebook-filter-chips" aria-label="Filter roster by submission status">
                      {(['ALL', ...itemStatuses] as const).filter((filter) => filter === 'ALL' || filter === 'PENDING' || statusCounts[filter] > 0 || rosterFilter === filter).map((filter) => (
                        <button
                          aria-pressed={rosterFilter === filter}
                          className={rosterFilter === filter ? 'active' : ''}
                          key={filter}
                          onClick={() => setRosterFilter(filter)}
                          type="button"
                        >
                          {rosterFilterLabel(filter)}
                        </button>
                      ))}
                    </div>
                    {supportsPaperScores ? (
                      <button
                        aria-pressed={paperScoreMode}
                        className={paperScoreMode ? 'button button--primary button--compact' : 'button button--secondary button--compact'}
                        onClick={togglePaperScoreMode}
                        type="button"
                      >
                        <Icon name="edit" />
                        <span>{paperScoreMode ? 'Close paper score entry' : 'Enter paper scores'}</span>
                      </button>
                    ) : null}
                  </div>
                  {paperScoreMode ? (
                    <p className="admin-message">
                      Enter checked-paper scores below. Blank fields are unchanged; zero is a valid score.
                    </p>
                  ) : null}
                  <div className="table-wrap">
                    <table className="admin-table gradebook-score-table mobile-card-table mobile-score-cards">
                      <thead>
                        <tr>
                          <th>Student</th>
                          <th>Submission</th>
                          {paperScoreMode ? <th>Paper score</th> : null}
                          <th>Score</th>
                          <th>Transmuted</th>
                          <th>Remarks</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleRoster.map((enrollment) => {
                          const key = scoreDraftKey(selectedItem.id, enrollment.student)
                          const score = scoresByCell.get(key)
                          const draft = scoreDraft[key] ?? scoreCellDraft(selectedItem, score)
                          const linkedActivity = data.activities.find(
                            (activity) => activity.id === selectedItem.module_activity,
                          )
                          const activityId = linkedActivity?.id ?? null
                          const supportsPaperEntry = Boolean(
                            linkedActivity?.activity_type === 'INTERACTIVE' && linkedActivity.lesson,
                          )
                          const paperAttempt = activityId
                            ? data.activityAttempts.find(
                              (attempt) =>
                                attempt.activity === activityId &&
                                attempt.student === enrollment.student &&
                                attempt.submission_method === 'PAPER' &&
                                attempt.paper_grade_item === selectedItem.id,
                            )
                            : null
                          const submittedOnlineAttempt = activityId
                            ? data.activityAttempts.some(
                              (attempt) =>
                                attempt.activity === activityId &&
                                attempt.student === enrollment.student &&
                                attempt.submission_method === 'ONLINE' &&
                                attempt.is_submitted,
                            )
                            : false
                          const recordedBy = paperAttempt?.recorded_by
                            ? data.users.find((user) => user.id === paperAttempt.recorded_by)
                            : null
                          const serverStatus = pagination?.rowStatuses[enrollment.student] as RosterStatus | undefined
                          const submissionStatus = serverStatus ?? getRosterStatus(
                            data,
                            selectedItem,
                            enrollment.student,
                          )
                          const paperKey = paperScoreDraftKey(selectedItem.id, enrollment.student)
                          const paperScoreEligible = supportsPaperEntry &&
                            !submittedOnlineAttempt &&
                            (submissionStatus === 'PENDING' || submissionStatus === 'PAPER')

                          return (
                            <tr key={enrollment.id}>
                              <td data-label="Student">
                                <strong>{enrollment.student_name}</strong>
                                <span>{enrollment.student_number}</span>
                              </td>
                              <td data-label="Submission">
                                <span className={`status-badge status-badge--${submissionStatus.toLowerCase()}`}>
                                  {rosterStatusLabel(submissionStatus)}
                                </span>
                                {paperAttempt && recordedBy ? (
                                  <small>
                                    Entered by {`${recordedBy.first_name} ${recordedBy.last_name}`.trim() || recordedBy.username}
                                  </small>
                                ) : null}
                              </td>
                              {paperScoreMode ? (
                                <td data-label="Paper score">
                                  <div className="paper-score-inline">
                                    <input
                                      aria-label={`Paper score for ${enrollment.student_name}`}
                                      className="gradebook-score-input"
                                      disabled={!paperScoreEligible || saving}
                                      max={numeric(selectedItem.points_possible)}
                                      min="0"
                                      onChange={(event) => editPaperScore(paperKey, event.target.value)}
                                      placeholder={paperScoreEligible ? 'Score' : 'Unavailable'}
                                      step="0.01"
                                      type="number"
                                      value={paperScoreDrafts[paperKey] ?? paperAttempt?.score ?? ''}
                                    />
                                    <small>/ {numeric(selectedItem.points_possible).toFixed(2)}</small>
                                  </div>
                                </td>
                              ) : null}
                              <td data-label="Score">
                                <input
                                  className="gradebook-score-input"
                                  max={numeric(selectedItem.points_possible)}
                                  min="0"
                                  disabled={saving || selectedItem.source_type !== 'MANUAL' || score?.status === 'EXCUSED' || score?.origin === 'OVERRIDE'}
                                  aria-label={`Score for ${enrollment.student_name}`}
                                  aria-invalid={Boolean(scoreIssues[key])}
                                  data-score-cell={key}
                                  onChange={(event) => editScore(key, { ...draft, rawScore: event.target.value })}
                                  step="0.01"
                                  placeholder="-"
                                  type="number"
                                  value={draft.rawScore}
                                />
                              </td>
                              <td data-label="Transmuted">{displayScore(score?.transmuted_grade ?? null)}</td>
                              <td data-label="Remarks">
                                <input
                                  className="gradebook-remarks-input"
                                  disabled={saving || selectedItem.source_type !== 'MANUAL' || score?.status === 'EXCUSED' || score?.origin === 'OVERRIDE'}
                                  aria-label={`Remarks for ${enrollment.student_name}`}
                                  maxLength={160}
                                  onChange={(event) => editScore(key, { ...draft, remarks: event.target.value })}
                                  value={draft.remarks}
                                />
                              </td>
                              <td data-label="Actions">
                                <div className="admin-actions admin-actions--compact">
                                  {score?.origin === 'AUTOMATIC' ? (
                                    <button disabled={saving} onClick={() => overrideScore(score.id, selectedItem.points_possible)} type="button">Override</button>
                                  ) : null}
                                  {score?.origin === 'OVERRIDE' ? (
                                    <button disabled={saving} onClick={() => clearOverride(score.id)} type="button">Clear override</button>
                                  ) : null}
                                  {score?.status !== 'EXCUSED' ? (
                                    <button disabled={saving} onClick={() => excuseScore(selectedItem, enrollment.student)} type="button">Excuse</button>
                                  ) : null}
                                  {supportsPaperEntry && paperAttempt ? (
                                    <button
                                      className="button button--primary button--compact"
                                      disabled={saving}
                                      onClick={() => setPaperScoreTarget({
                                        attemptId: paperAttempt.id,
                                        item: selectedItem,
                                        student: enrollment.student,
                                        studentName: enrollment.student_name,
                                      })}
                                      type="button"
                                    >
                                      Edit paper score
                                    </button>
                                  ) : null}
                                  {supportsPaperEntry && !paperAttempt && !submittedOnlineAttempt ? (
                                    <button
                                      className="button button--primary button--compact"
                                      disabled={saving}
                                      onClick={() => setPaperScoreTarget({
                                        attemptId: null,
                                        item: selectedItem,
                                        student: enrollment.student,
                                        studentName: enrollment.student_name,
                                      })}
                                      type="button"
                                    >
                                      Enter paper score
                                    </button>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                        {!roster.length && !pagination?.isChangingRoster ? (
                          <tr>
                            <td colSpan={paperScoreMode ? 7 : 6}>{pagination?.totalCount ? 'No students match the current score filters.' : 'No active students in this class.'}</td>
                          </tr>
                        ) : null}
                        {roster.length && !visibleRoster.length ? (
                          <tr>
                            <td colSpan={paperScoreMode ? 7 : 6}>No students match the current score filters.</td>
                          </tr>
                        ) : null}
                      </tbody>
                    </table>
                    {pagination ? <ProgressiveRosterFooter pagination={pagination} /> : null}
                  </div>
                  {paperScoreMode ? (
                    <button
                      className="button button--primary gradebook-save-button"
                      disabled={saving || !hasPaperScoreDrafts}
                      onClick={() => void savePaperScoreBatch()}
                      type="button"
                    >
                      <Icon name="save" />
                      <span>{saving ? 'Saving paper scores...' : 'Save paper scores'}</span>
                    </button>
                  ) : selectedItem.source_type === 'MANUAL' ? (
                    <button
                      className="button button--primary gradebook-save-button"
                      disabled={saving || !itemDraftCount}
                      onClick={() => void saveScores()}
                      type="button"
                    >
                      <Icon name="save" />
                      <span>{saving ? 'Saving...' : `Save ${itemDraftCount || ''} score change${itemDraftCount === 1 ? '' : 's'}`}</span>
                    </button>
                  ) : null}
                </>
              ) : (
                null
              )}

              {viewMode === 'MATRIX' ? (
                <MatrixScorePanel
                  data={data}
                  dirtyCount={scoreDraftCount}
                  filter={rosterFilter}
                  items={items}
                  roster={roster}
                  saving={saving}
                  scoreDraft={scoreDraft}
                  selectedCategoryId={selectedCategory.id}
                  selectedScheduleId={selectedSchedule?.id ?? 0}
                  setFilter={setRosterFilter}
                  editScore={editScore}
                  applyPaste={applyMatrixPaste}
                  scoresByCell={scoresByCell}
                  scoreIssues={scoreIssues}
                  setStudentQuery={setStudentQuery}
                  studentQuery={studentQuery}
                  visibleRoster={visibleRoster}
                  pagination={pagination}
                  onSave={() => void saveMatrixScores()}
                />
              ) : null}

              {message ? <p className="admin-message" role="status">{message}</p> : null}
              {selectedSchedule ? <GradebookHistoryPanel api={api} schedule={selectedSchedule.id} item={selectedItem?.id} student={focusedStudent?.student} /> : null}

              {viewMode === 'ITEM' && !selectedItem ? (
                <p className="admin-empty-line">Select or create a grade item to enter scores.</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>
      {paperScoreTarget ? (
        <PaperActivityScoreDialog
          api={api}
          data={data}
          key={`${paperScoreTarget.item.id}:${paperScoreTarget.student}:${paperScoreTarget.attemptId ?? 'new'}`}
          onClose={() => setPaperScoreTarget(null)}
          onSaved={async (attempt) => {
            const wasCorrection = paperScoreTarget.attemptId !== null
            const scoreMessage = `${paperScoreTarget.studentName}: ${displayScore(attempt.score)} / ${displayScore(attempt.max_score)}`
            let next: { student: number | null; name?: string } = { student: null }
            if (!wasCorrection) {
              try {
                next = await api(`/grades/items/${paperScoreTarget.item.id}/next-paper-student/?after=${paperScoreTarget.student}`)
              } catch {
                void refresh()
                setMessage(`Saved ${scoreMessage}. The next pending student could not be loaded.`)
                setPaperScoreTarget(null)
                return
              }
            }
            void refresh()
            if (wasCorrection) {
              setMessage(`Paper score corrected. ${scoreMessage}.`)
              setPaperScoreTarget(null)
            } else if (next.student) {
              setMessage(`Saved ${scoreMessage}. Opening the next pending student.`)
              setPaperScoreTarget({
                attemptId: null, item: paperScoreTarget.item, student: next.student, studentName: next.name ?? '',
                notice: `Saved ${scoreMessage}. Next pending student:`,
              })
            } else {
              setMessage(`Saved ${scoreMessage}. Paper entry complete: no pending students remain.`)
              setPaperScoreTarget(null)
            }
          }}
          target={paperScoreTarget}
        />
      ) : null}
      {scoreAction ? <GradebookActionDialog action={scoreAction} close={() => setScoreAction(null)} /> : null}
      {confirmPaperScoreDiscard ? (
        <div aria-labelledby="discard-paper-batch-title" aria-modal="true" className="class-score-discard" role="alertdialog">
          <div>
            <strong id="discard-paper-batch-title">Discard unsaved paper scores?</strong>
            <span>Scores entered in the roster have not been saved.</span>
            <div className="class-modal-actions">
              <button className="button button--secondary" onClick={() => setConfirmPaperScoreDiscard(false)} type="button">Keep editing</button>
              <button className="button button--danger" onClick={discardPaperScoreDrafts} type="button">Discard scores</button>
            </div>
          </div>
        </div>
      ) : null}
    </Page>
  )
}

function PaperActivityScoreDialog({
  api,
  data,
  onClose,
  onSaved,
  target,
}: {
  api: AuthedRequest
  data: RouteData
  onClose: () => void
  onSaved: (attempt: ModuleActivityAttempt) => Promise<void>
  target: PaperScoreTarget
}) {
  const activity = data.activities.find(
    (candidate) => candidate.id === target.item.module_activity,
  ) ?? null
  const existingAttempt = target.attemptId
    ? data.activityAttempts.find((attempt) => attempt.id === target.attemptId) ?? null
    : null
  const initialScore = existingAttempt?.score ?? ''
  const [score, setScore] = useState(initialScore)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [dirty, setDirty] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const maxScore = numeric(target.item.points_possible)
  const enteredScore = score.trim() === '' ? null : Number(score)
  const percentage = enteredScore !== null && Number.isFinite(enteredScore) && maxScore > 0
    ? (enteredScore / maxScore) * 100
    : null

  function requestClose() {
    if (dirty) setConfirmDiscard(true)
    else onClose()
  }

  async function savePaperScore() {
    if (score.trim() === '') {
      setMessage('Enter the score from the checked paper. Zero is a valid score.')
      return
    }
    setSaving(true)
    setMessage('')

    try {
      let attempt: ModuleActivityAttempt
      if (target.attemptId) {
        attempt = await api<ModuleActivityAttempt>(
          `/modules/activity-attempts/${target.attemptId}/paper-score/`,
          { body: JSON.stringify({ score }), method: 'PUT' },
        )
      } else {
        const result = await api<PaperActivityScoreBatchResult>(
          '/modules/activity-attempts/paper-scores/',
          {
            body: JSON.stringify({
              grade_item: target.item.id,
              scores: [{ score, student: target.student }],
            } satisfies PaperActivityScoreBatchRequest),
            method: 'POST',
          },
        )
        attempt = result.attempts[0]
      }
      setDirty(false)
      await onSaved(attempt)
    } catch (error) {
      setMessage(toErrorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div aria-labelledby="paper-score-title" aria-modal="true" className="attendance-modal" role="dialog">
      <div className="attendance-modal__backdrop" onClick={saving ? undefined : requestClose} />
      <form
        className="attendance-modal__panel paper-score-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            if (confirmDiscard) setConfirmDiscard(false)
            else requestClose()
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault()
            void savePaperScore()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void savePaperScore()
        }}
      >
        <div className="attendance-modal__header">
          <div>
            <strong id="paper-score-title">
              {target.attemptId ? 'Correct paper score' : 'Enter paper score'}
            </strong>
            <span>{target.studentName} · {activity?.title ?? target.item.title}</span>
          </div>
          <button aria-label="Close paper score" className="icon-button" disabled={saving} onClick={requestClose} type="button">
            <Icon name="close" />
          </button>
        </div>

        <div className="paper-score-dialog__body">
          {target.notice ? <p className="admin-message" role="status">{target.notice} {target.studentName}</p> : null}
          <p>Enter the total from the checked printed copy. This records a paper submission against the same linked Quiz.</p>
          <dl className="paper-score-dialog__context">
            <div><dt>Student</dt><dd>{target.studentName}</dd></div>
            <div><dt>Activity</dt><dd>{activity?.title ?? target.item.title}</dd></div>
            <div><dt>Maximum score</dt><dd>{formatNumber(maxScore)}</dd></div>
          </dl>
          <label className="admin-field paper-score-dialog__input">
            <span>Paper score</span>
            <input
              autoFocus
              max={maxScore}
              min="0"
              onChange={(event) => {
                setScore(event.target.value)
                setDirty(event.target.value !== initialScore)
                setMessage('')
              }}
              placeholder={`0 to ${formatNumber(maxScore)}`}
              step="0.01"
              type="number"
              value={score}
            />
          </label>
          <div aria-live="polite" className="paper-score-dialog__preview">
            <span>Calculated result</span>
            <strong>
              {enteredScore === null || !Number.isFinite(enteredScore)
                ? `— / ${formatNumber(maxScore)}`
                : `${formatNumber(enteredScore)} / ${formatNumber(maxScore)}`}
            </strong>
            <span>{percentage === null ? 'Enter a score to see the percentage.' : `${formatNumber(percentage)}%`}</span>
          </div>
          {message ? <p className="admin-message" role="alert">{message}</p> : null}
        </div>

        <div className="class-modal-actions">
          <span className="paper-score-shortcut">Ctrl/Cmd+S to save</span>
          <button className="button button--secondary" disabled={saving} onClick={requestClose} type="button">Cancel</button>
          <button className="button button--primary" disabled={saving} type="submit">
            <Icon name="save" />
            <span>{saving ? 'Saving...' : target.attemptId ? 'Update paper score' : 'Save paper score'}</span>
          </button>
        </div>
        {confirmDiscard ? (
          <div aria-labelledby="discard-paper-title" aria-modal="true" className="class-score-discard" role="alertdialog">
            <div>
              <strong id="discard-paper-title">Discard unsaved paper score?</strong>
              <span>The score change for {target.studentName} will be lost.</span>
              <div className="class-modal-actions">
                <button className="button button--secondary" onClick={() => setConfirmDiscard(false)} type="button">Keep editing</button>
                <button className="button button--danger" onClick={onClose} type="button">Discard changes</button>
              </div>
            </div>
          </div>
        ) : null}
      </form>
    </div>
  )
}

function MatrixScorePanel({
  data,
  dirtyCount,
  filter,
  items,
  onSave,
  pagination,
  roster,
  saving,
  scoreDraft,
  selectedCategoryId,
  selectedScheduleId,
  setFilter,
  editScore,
  applyPaste,
  scoresByCell,
  scoreIssues,
  setStudentQuery,
  studentQuery,
  visibleRoster,
}: {
  data: RouteData
  dirtyCount: number
  filter: RosterFilter
  items: GradeItem[]
  onSave: () => void
  pagination?: GradebookPaginationState
  roster: {
    id: number
    student: number
    student_name: string
    student_number: string
  }[]
  saving: boolean
  scoreDraft: ScoreDraft
  selectedCategoryId: number
  selectedScheduleId: number
  setFilter: (value: RosterFilter) => void
  editScore: (key: string, draft: ScoreCellDraft) => void
  applyPaste: (drafts: ScoreDraft) => boolean
  scoresByCell: Map<string, RouteData['gradeItemScores'][number]>
  scoreIssues: Record<string, string>
  setStudentQuery: (value: string) => void
  studentQuery: string
  visibleRoster: {
    id: number
    student: number
    student_name: string
    student_number: string
  }[]
}) {
  const table = useRef<HTMLTableElement>(null)
  const [paste, setPaste] = useState<{ drafts: ScoreDraft; skipped: number; errors: string[] } | null>(null)

  function previewPaste(text: string, firstRow: number, firstColumn: number) {
    const drafts: ScoreDraft = {}
    const errors: string[] = []
    let skipped = 0
    text.trimEnd().split(/\r?\n/).forEach((line, row) => {
      line.split('\t').forEach((cell, column) => {
        const value = cell.trim()
        if (!value) {
          skipped += 1
          return
        }
        const enrollment = visibleRoster[firstRow + row]
        const item = items[firstColumn + column]
        if (!enrollment || !item) {
          errors.push(`Clipboard row ${row + 1}, column ${column + 1} is outside the loaded grid.`)
          return
        }
        const key = scoreDraftKey(item.id, enrollment.student)
        const score = scoresByCell.get(key)
        if (item.source_type !== 'MANUAL' || score?.status === 'EXCUSED' || score?.origin === 'OVERRIDE') {
          errors.push(`${enrollment.student_name} · ${item.title} is read-only.`)
          return
        }
        if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value) || Number(value) > numeric(item.points_possible)) {
          errors.push(`${enrollment.student_name} · ${item.title} needs a score from 0 to ${item.points_possible} with up to two decimal places.`)
          return
        }
        drafts[key] = { ...(scoreDraft[key] ?? scoreCellDraft(item, score)), rawScore: value }
      })
    })
    setPaste({ drafts, skipped, errors })
  }

  return (
    <>
      <div className="gradebook-score-tools">
        <label className="admin-search gradebook-student-search">
          <Icon name="search" />
          <input
            onChange={(event) => setStudentQuery(event.target.value)}
            placeholder="Search student or student number"
            type="search"
            value={studentQuery}
          />
        </label>
        <div className="gradebook-filter-chips" aria-label="Filter roster by submission status">
          {(['ALL', 'PENDING', 'COMPLETE'] as const).map((option) => (
            <button
              aria-pressed={filter === option}
              className={filter === option ? 'active' : ''}
              key={option}
              onClick={() => setFilter(option)}
              type="button"
            >
              {rosterFilterLabel(option)}
            </button>
          ))}
        </div>
      </div>
      {paste ? <div className="admin-message" role="status">
        <strong>Paste preview</strong>
        <p>{Object.keys(paste.drafts).length} valid scores · {paste.skipped} blanks skipped · {paste.errors.length} issues</p>
        {paste.errors.length ? <ul>{paste.errors.slice(0, 8).map((error, index) => <li key={index}>{error}</li>)}</ul> : null}
        <button type="button" disabled={saving || Boolean(paste.errors.length) || !Object.keys(paste.drafts).length} onClick={() => {
          if (applyPaste(paste.drafts)) setPaste(null)
        }}>Apply to pending edits</button>{' '}
        <button type="button" onClick={() => setPaste(null)}>Cancel paste</button>
      </div> : null}
      <div className="table-wrap">
        <table ref={table} className="admin-table gradebook-matrix-table mobile-card-table mobile-grade-matrix">
          <thead>
            <tr>
              <th>Student</th>
              {items.map((item) => (
                <th key={item.id}>
                  <span>{item.source_title || item.title}</span>
                  <small>{numeric(item.points_possible).toFixed(2)} pts - {sourceTypeLabel(item.source_type)}</small>
                </th>
              ))}
              <th>Total</th>
              <th>Grade</th>
            </tr>
          </thead>
          <tbody>
            {visibleRoster.map((enrollment, rowIndex) => {
              const categoryGrade = findCategoryGrade(
                data,
                selectedCategoryId,
                enrollment.student,
                selectedScheduleId,
              )

              return (
                <tr key={enrollment.id}>
                  <td data-label="Student">
                    <strong>{enrollment.student_name}</strong>
                    <span>{enrollment.student_number}</span>
                  </td>
                  {items.map((item, columnIndex) => {
                    const key = scoreDraftKey(item.id, enrollment.student)
                    const score = scoresByCell.get(key)
                    const draft = scoreDraft[key] ?? scoreCellDraft(item, score)

                    return (
                      <td data-label={item.source_title || item.title} key={item.id}>
                        <input
                          className="gradebook-score-input gradebook-score-input--matrix"
                          max={numeric(item.points_possible)}
                          min="0"
                          disabled={saving || item.source_type !== 'MANUAL' || score?.status === 'EXCUSED' || score?.origin === 'OVERRIDE'}
                          aria-label={`${item.title} score for ${enrollment.student_name}`}
                          aria-invalid={Boolean(scoreIssues[key])}
                          data-score-cell={key}
                          data-grid-row={rowIndex}
                          data-grid-column={columnIndex}
                          onChange={(event) => editScore(key, { ...draft, rawScore: event.target.value })}
                          onPaste={(event) => {
                            const value = event.clipboardData.getData('text/plain')
                            if (!/[\t\n]/.test(value)) return
                            event.preventDefault()
                            previewPaste(value, rowIndex, columnIndex)
                          }}
                          onKeyDown={(event) => {
                            const directions: Record<string, [number, number]> = {
                              ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
                            }
                            const move = event.key === 'Enter' ? [event.shiftKey ? -1 : 1, 0] : event.altKey ? directions[event.key] : undefined
                            if (!move) return
                            event.preventDefault()
                            const row = rowIndex + move[0]
                            const column = columnIndex + move[1]
                            table.current?.querySelector<HTMLInputElement>(`input[data-grid-row="${row}"][data-grid-column="${column}"]:enabled`)?.focus()
                          }}
                          step="0.01"
                          placeholder="-"
                          type="number"
                          value={draft.rawScore}
                        />
                      </td>
                    )
                  })}
                  <td data-label="Total">
                    {categoryGrade?.completion_status === 'COMPLETE'
                      ? `${numeric(categoryGrade.raw_score).toFixed(2)} / ${numeric(categoryGrade.total_score).toFixed(2)}`
                      : categoryGrade ? `Pending (${categoryGrade.pending_item_count})` : '-'}
                  </td>
                  <td data-label="Grade">
                    {categoryGrade?.completion_status === 'COMPLETE'
                      ? `${displayScore(categoryGrade.transmuted_grade)} / ${displayScore(categoryGrade.weighted_score)}`
                      : '-'}
                  </td>
                </tr>
              )
            })}
            {!items.length ? (
              <tr>
                <td colSpan={3}>No grade items in this category yet.</td>
              </tr>
            ) : null}
            {items.length && !roster.length ? (
              <tr>
                <td colSpan={items.length + 3}>No active students in this class.</td>
              </tr>
            ) : null}
            {items.length && roster.length && !visibleRoster.length ? (
              <tr>
                <td colSpan={items.length + 3}>No students match the current score filters.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {pagination ? <ProgressiveRosterFooter pagination={pagination} /> : null}
      </div>
      <button
        className="button button--primary gradebook-save-button"
        disabled={saving || !items.length || !dirtyCount}
        onClick={onSave}
        type="button"
      >
        <Icon name="save" />
        <span>{saving ? 'Saving...' : `Save ${dirtyCount || ''} score change${dirtyCount === 1 ? '' : 's'}`}</span>
      </button>
    </>
  )
}

function ProgressiveRosterFooter({ pagination }: { pagination: GradebookPaginationState }) {
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const target = sentinelRef.current
    if (!target || !pagination.hasNextPage || pagination.isFetchNextPageError) return
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && !pagination.isFetchingNextPage) {
        void pagination.loadMore()
      }
    }, { rootMargin: '0px 0px 180px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [pagination])
  return (
    <div className="gradebook-progressive-footer" ref={sentinelRef}>
      <span aria-live="polite">
        Showing {pagination.loaded} of {pagination.count}
        {pagination.count !== pagination.totalCount ? ` matching (${pagination.totalCount} total)` : ''}
      </span>
      {pagination.isRefreshing ? <span className="progressive-resource__refreshing">Updating…</span> : null}
      {pagination.hasNextPage && !pagination.isFetchNextPageError ? (
        <button className="button button--secondary button--compact" disabled={pagination.isFetchingNextPage} onClick={() => void pagination.loadMore()} type="button">
          {pagination.isFetchingNextPage ? 'Loading more…' : 'Load more'}
        </button>
      ) : null}
      {pagination.isFetchNextPageError ? <button className="button button--secondary button--compact" onClick={() => void pagination.loadMore()} type="button">Retry loading more</button> : null}
    </div>
  )
}

function getSourcePayload(sourceType: GradeItemSourceType, sourceId: string) {
  if (sourceType === 'MODULE_ACTIVITY') {
    return { module_activity: Number(sourceId) }
  }
  if (sourceType === 'ATTENDANCE') {
    return { attendance_session: Number(sourceId) }
  }
  return {}
}

function getRosterStatus(
  data: RouteData,
  item: GradeItem | null,
  studentId: number,
): RosterStatus {
  if (!item) return 'PENDING'
  const score = findItemScore(data, item.id, studentId)
  if (score?.status === 'EXCUSED') return 'EXCUSED'
  if (score?.origin === 'OVERRIDE') return 'OVERRIDDEN'
  if (item.module_activity) {
    const paper = data.activityAttempts.some(
      (attempt) =>
        attempt.activity === item.module_activity &&
        attempt.student === studentId &&
        attempt.submission_method === 'PAPER' &&
        attempt.paper_grade_item === item.id &&
        attempt.is_submitted,
    )
    if (paper) return 'PAPER'
    const online = data.activityAttempts.some(
      (attempt) =>
        attempt.activity === item.module_activity &&
        attempt.student === studentId &&
        attempt.submission_method === 'ONLINE' &&
        attempt.is_submitted,
    )
    if (online) return score ? 'ONLINE' : 'REVIEW'
  }
  return score ? (item.source_type === 'ATTENDANCE' ? 'ATTENDANCE' : 'MANUAL') : 'PENDING'
}

function getRosterStatusCounts(
  data: RouteData,
  item: GradeItem | null,
  roster: Array<{ student: number }>,
): Record<RosterStatus, number> {
  const counts = { PENDING: 0, ONLINE: 0, REVIEW: 0, PAPER: 0, MANUAL: 0, ATTENDANCE: 0, EXCUSED: 0, OVERRIDDEN: 0 }
  roster.forEach((enrollment) => {
    counts[getRosterStatus(data, item, enrollment.student)] += 1
  })
  return counts
}

function rosterFilterLabel(filter: RosterFilter) {
  return ({
    ALL: 'All',
    PENDING: 'Pending',
    ONLINE: 'Online',
    REVIEW: 'Needs review',
    MANUAL: 'Manual',
    ATTENDANCE: 'Attendance',
    COMPLETE: 'Complete',
    PAPER: 'Paper',
    EXCUSED: 'Excused',
    OVERRIDDEN: 'Overridden',
  } as const)[filter]
}

function rosterStatusLabel(status: RosterStatus) {
  return ({
    PENDING: 'Waiting for response',
    ONLINE: 'Submitted online',
    REVIEW: 'Online · needs review',
    MANUAL: 'Recorded manually',
    ATTENDANCE: 'Synced from attendance',
    PAPER: 'Paper entered',
    EXCUSED: 'Excused',
    OVERRIDDEN: 'Score overridden',
  } as const)[status]
}

function setUrlValue(params: URLSearchParams, key: string, value: string | number | null | undefined) {
  if (value === null || value === undefined || value === '') params.delete(key)
  else params.set(key, String(value))
}

function findItemScore(data: RouteData, itemId: number, studentId: number) {
  return data.gradeItemScores.find(
    (score) => score.grade_item === itemId && score.student === studentId,
  )
}

function findCategoryGrade(
  data: RouteData,
  categoryId: number,
  studentId: number,
  scheduleId: number,
) {
  return data.categoryGrades.find(
    (grade) =>
      grade.grade_category === categoryId &&
      grade.student === studentId &&
      grade.schedule === scheduleId,
  )
}

function scoreCellDraft(item: GradeItem, score: RouteData['gradeItemScores'][number] | undefined): ScoreCellDraft {
  return {
    rawScore: score?.raw_score ?? '',
    remarks: score?.remarks ?? '',
    originalScore: score?.raw_score ?? null,
    scoreRevision: score?.computed_at ?? null,
    itemRevision: item.updated_at,
  }
}

function getScoreIssues(error: unknown, changes: Array<{ grade_item: number; student: number }>) {
  if (!(error instanceof ApiError) || typeof error.data !== 'object' || !error.data || !('changes' in error.data)) return {}
  const failures = error.data.changes
  if (!failures || typeof failures !== 'object' || Array.isArray(failures)) return {}
  const messages: Record<string, string> = {}
  for (const [index, fields] of Object.entries(failures)) {
    const change = changes[Number(index)]
    if (!change || !fields || typeof fields !== 'object') continue
    const detail = Object.entries(fields).map(([field, value]) => field === 'current' ? `Saved value ${value}` : String(value)).join(' ')
    messages[scoreDraftKey(change.grade_item, change.student)] = detail
  }
  return messages
}

function scoreDraftKey(itemId: number, studentId: number) {
  return `${itemId}:${studentId}`
}

function paperScoreDraftKey(itemId: number, studentId: number) {
  return `paper:${itemId}:${studentId}`
}

function formatNumber(value: number) {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

function sourceTypeLabel(sourceType: GradeItemSourceType) {
  return sourceTypes.find((source) => source.value === sourceType)?.label ?? sourceType
}

function useDebouncedValue<T>(value: T, delay: number) {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timeout = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timeout)
  }, [delay, value])
  return debounced
}

function periodLabel(period: (typeof periods)[number]) {
  return period.charAt(0) + period.slice(1).toLowerCase()
}
