import { useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '../../api'
import type { AuthedRequest } from '../../app/types'
import type { GradeItem, StudentGradeItemScore } from '../../types'
import { toErrorMessage } from '../../utils/format'
import { gradePublicationPeriodLabel, gradingPeriods } from '../../utils/grades'
import type { StudentClassGrades } from './StudentAcademicOverview'

type ScoreDraft = {
  value: string
  originalValue: string
  scoreRevision: string | null
  itemRevision: string
  remarks: string
  title: string
}

type Feedback = { kind: 'success' | 'error'; text: string }

type Props = {
  api: AuthedRequest
  data: StudentClassGrades
  schedule: number
  student: number
  editable: boolean
  report: (dirty: boolean, busy: boolean) => void
  refresh: () => Promise<unknown>
  afterSave: () => Promise<void>
}

function isManualEntry(item: GradeItem, score?: StudentGradeItemScore) {
  return item.source_type === 'MANUAL' && (!score || (score.origin === 'MANUAL' && score.status !== 'EXCUSED'))
}

function scoreDraft(item: GradeItem, score: StudentGradeItemScore | undefined, value: string): ScoreDraft {
  return {
    value, originalValue: score?.raw_score ?? '', scoreRevision: score?.computed_at ?? null,
    itemRevision: item.updated_at, remarks: score?.remarks ?? '', title: item.title,
  }
}

function savedScoreLabel(score?: StudentGradeItemScore) {
  if (score?.status === 'EXCUSED') return 'Excused'
  return score?.raw_score ?? 'Pending'
}

function indexedIssues(error: ApiError, changes: Array<{ grade_item: number }>) {
  const data = error.data
  if (!data || typeof data !== 'object' || !('changes' in data) || !data.changes || typeof data.changes !== 'object') return {}

  const issues: Record<number, string> = {}
  for (const [index, fields] of Object.entries(data.changes)) {
    const change = changes[Number(index)]
    if (!change) continue
    issues[change.grade_item] = fields && typeof fields === 'object'
      ? Object.entries(fields).filter(([key]) => key !== 'current').flatMap(([, value]) => value).join(' ')
      : String(fields)
  }
  return issues
}

export function StudentScoreEditor({ api, data, schedule, student, editable, report: useGuard, refresh, afterSave }: Props) {
  const [period, setPeriod] = useState('')
  const [category, setCategory] = useState('')
  const [search, setSearch] = useState('')
  const [needsScore, setNeedsScore] = useState(false)
  const [drafts, setDrafts] = useState<Record<number, ScoreDraft>>({})
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [errors, setErrors] = useState<Record<number, string>>({})
  const [conflicts, setConflicts] = useState<Record<number, string>>({})
  const [reviewReady, setReviewReady] = useState(false)
  const conflictPanel = useRef<HTMLElement>(null)
  const id = useId()

  const items = new Map(data.grade_items.map((item) => [item.id, item]))
  const scores = new Map(data.grade_item_scores.map((score) => [score.grade_item, score]))
  const populatedCategories = new Set(data.grade_items.map((item) => item.grade_category))
  const categories = gradingPeriods.flatMap((key) => data.grade_categories.filter(
    (row) => row.grading_period === key && populatedCategories.has(row.id),
  ))
  const categoryOptions = categories.filter((row) => !period || row.grading_period === period)
  const query = search.trim().toLocaleLowerCase()
  const groups = categoryOptions
    .filter((row) => !category || String(row.id) === category)
    .map((row) => ({
      category: row,
      items: data.grade_items.filter((item) => {
        if (item.grade_category !== row.id) return false
        if (query && !item.title.toLocaleLowerCase().includes(query)) return false
        const score = scores.get(item.id)
        return !needsScore || (!score || (score.status !== 'EXCUSED' && score.raw_score === null))
      }),
    }))
    .filter((group) => group.items.length > 0)
  const visibleIds = new Set(groups.flatMap((group) => group.items.map((item) => item.id)))
  const draftIds = Object.keys(drafts).map(Number)
  const hiddenDrafts = draftIds.filter((itemId) => !visibleIds.has(itemId)).length
  const conflictIds = Object.keys(conflicts).map(Number)
  useGuard(draftIds.length > 0, busy)

  function resetFilters() {
    setPeriod('')
    setCategory('')
    setSearch('')
    setNeedsScore(false)
  }

  function removeDraft(itemId: number) {
    setDrafts((current) => withoutItem(current, itemId))
    setErrors((current) => withoutItem(current, itemId))
  }

  function editScore(item: GradeItem, score: StudentGradeItemScore | undefined, value: string) {
    setDrafts((current) => {
      const draft = current[item.id] ?? scoreDraft(item, score, value)
      if (!conflicts[item.id] && (value === draft.originalValue || (
        value && draft.originalValue && Number(value) === Number(draft.originalValue)
      ))) return withoutItem(current, item.id)

      return { ...current, [item.id]: { ...draft, value } }
    })
    setErrors((current) => withoutItem(current, item.id))
    setFeedback(null)
  }

  function discardAll() {
    if (!window.confirm('Discard unsaved score changes?')) return
    setDrafts({})
    setErrors({})
    setConflicts({})
    setFeedback(null)
  }

  async function loadConflictScores() {
    setReviewReady(false)
    try {
      await refresh()
      setReviewReady(true)
    } catch {
      setFeedback({ kind: 'error', text: 'Could not load saved scores. Your edits are still here.' })
    }
  }

  function resolveConflict(itemId: number, choice: 'saved' | 'draft') {
    if (!reviewReady || busy) return
    if (choice === 'draft') {
      const item = items.get(itemId)
      const saved = scores.get(itemId)
      if (!item || !editable) return
      setDrafts((current) => ({ ...current, [itemId]: scoreDraft(item, saved, current[itemId].value) }))
    } else {
      removeDraft(itemId)
    }
    setConflicts((current) => withoutItem(current, itemId))
    setFeedback(null)
  }

  async function save() {
    if (!editable || busy || conflictIds.length || !draftIds.length) return
    const validation: Record<number, string> = {}
    const changes = []
    for (const itemId of draftIds) {
      const entry = drafts[itemId]
      const item = items.get(itemId)
      const value = entry.value.trim()
      if (!item) {
        validation[itemId] = 'This score can no longer be edited here.'
        continue
      }
      if (!value && !isManualEntry(item, scores.get(itemId))) {
        validation[itemId] = 'Enter a score. Use score options to restore the original source score.'
        continue
      }
      if (value && (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value) || Number(value) > Number(item.points_possible))) {
        validation[itemId] = `Enter a number from 0 to ${item.points_possible}, with up to two decimal places.`
        continue
      }
      if (value === entry.originalValue) continue
      changes.push({
        grade_item: itemId, student, operation: isManualEntry(item, scores.get(itemId)) ? (value ? 'upsert' : 'delete') : 'override', raw_score: value,
        reason: 'Score entered from student grade view',
        remarks: entry.remarks, score_revision: entry.scoreRevision, item_revision: entry.itemRevision,
      })
    }
    if (Object.keys(validation).length) {
      setErrors(validation)
      setFeedback({ kind: 'error', text: 'Review the highlighted scores before saving.' })
      return
    }
    if (!changes.length) {
      setDrafts({})
      setFeedback({ kind: 'success', text: 'No scores changed.' })
      return
    }

    setBusy(true)
    setFeedback(null)
    setErrors({})
    try {
      await api('/grades/item-scores/batch/', { method: 'POST', body: JSON.stringify({ changes }) })
      setDrafts({})
      setFeedback({ kind: 'success', text: 'Scores saved.' })
      await afterSave()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const issues = indexedIssues(error, changes)
        setConflicts(Object.keys(issues).length ? issues : Object.fromEntries(
          changes.map(({ grade_item }) => [grade_item, 'The saved score may have changed.']),
        ))
        setFeedback({ kind: 'error', text: 'Saved grades changed. Your edits are still here.' })
        await loadConflictScores()
      } else {
        const issues = error instanceof ApiError ? indexedIssues(error, changes) : {}
        setErrors(issues)
        setFeedback({ kind: 'error', text: Object.keys(issues).length
          ? 'Could not save scores. Review the highlighted entries.'
          : `Could not save scores. ${toErrorMessage(error)}` })
      }
    } finally {
      setBusy(false)
    }
  }

  const invisibleErrors = Object.keys(errors).some((key) => !visibleIds.has(Number(key)) && items.has(Number(key)))
  const lockedErrors = Object.keys(errors).map(Number).filter((key) => {
    const item = items.get(key)
    return !item
  })

  return <section className="students-score-editor" aria-labelledby={`${id}-title`}>
    <div>
      <h3 id={`${id}-title`}>Scores</h3>
      {editable && data.grade_items.length > 0 ? <p>Enter scores below and save your changes. Scores for linked activities are saved as overrides. Clearing a manual score removes it.</p> : null}
    </div>
    {data.grade_items.length > 0 ? <div className="students-score-filters" role="group" aria-label="Score filters">
      <label className="admin-field"><span>Grading period</span>
        <select value={period} onChange={(event) => { setPeriod(event.target.value); setCategory('') }}>
          <option value="">All periods</option>
          {gradingPeriods.map((key) => <option key={key} value={key}>{gradePublicationPeriodLabel(key)}</option>)}
        </select>
      </label>
      <label className="admin-field"><span>Category</span>
        <select value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value="">All categories</option>
          {categoryOptions.map((row) => <option key={row.id} value={row.id}>
            {row.name}{period ? '' : ` · ${gradePublicationPeriodLabel(row.grading_period)}`}
          </option>)}
        </select>
      </label>
      <label className="admin-field"><span>Find a score item</span>
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by item title" />
      </label>
      <label className="admin-check students-needs-score">
        <input type="checkbox" checked={needsScore} onChange={(event) => setNeedsScore(event.target.checked)} />
        <span>Needs a score</span>
      </label>
    </div> : null}

    {conflictIds.length ? <section className="students-score-conflicts" ref={conflictPanel} tabIndex={-1} aria-labelledby={`${id}-conflicts`}>
      <h4 id={`${id}-conflicts`}>Review conflicting scores</h4>
      <p>Choose which value to keep for each item. Your other edits will stay pending.</p>
      {!reviewReady && !busy ? <button className="button button--secondary" type="button" onClick={() => {
        setBusy(true)
        void loadConflictScores().finally(() => setBusy(false))
      }}>Retry loading saved scores</button> : null}
      {conflictIds.map((itemId) => {
        const item = items.get(itemId)
        const saved = scores.get(itemId)
        const draft = drafts[itemId]
        return <article key={itemId}>
          <strong>{item?.title ?? draft.title}</strong>
          <p>{conflicts[itemId]}</p>
          <dl>
            <div><dt>Saved score</dt><dd>{reviewReady ? (item ? savedScoreLabel(saved) : 'Item removed') : 'Unavailable'}</dd></div>
            <div><dt>Your edit</dt><dd>{draft.value || 'Clear score'}</dd></div>
          </dl>
          <div className="students-academic__actions">
            <button className="button button--secondary" type="button" disabled={!reviewReady || busy}
              aria-label={`Use saved score for ${draft.title}`} onClick={() => resolveConflict(itemId, 'saved')}>Use saved score</button>
            {item && editable ? <button className="button button--secondary" type="button"
              disabled={!reviewReady || busy} aria-label={`Keep my edit for ${draft.title}`}
              onClick={() => resolveConflict(itemId, 'draft')}>Keep my edit</button> : null}
          </div>
        </article>
      })}
    </section> : null}
    {lockedErrors.map((itemId) => <div className="students-score-feedback students-score-feedback--error" key={itemId}>
      <p>{drafts[itemId]?.title}: {errors[itemId]}</p>
      <button className="button button--secondary" type="button" onClick={() => removeDraft(itemId)}>Discard this edit</button>
    </div>)}

    {data.grade_items.length === 0 ? <p>No grade items have been added to this class yet.</p>
      : visibleIds.size === 0 ? <div className="students-score-empty">
        <p>{needsScore && !query && !period && !category ? 'No items need a score.' : 'No score items match these filters.'}</p>
        <button className="button button--secondary" type="button" onClick={resetFilters}>Clear score filters</button>
      </div> : <p className="students-score-count" role="status">{visibleIds.size} {visibleIds.size === 1 ? 'item' : 'items'} shown</p>}

    {groups.map(({ category: group, items: groupItems }) => <section className="students-score-group" key={group.id}>
      <h4>{gradePublicationPeriodLabel(group.grading_period)} · {group.name}</h4>
      {groupItems.map((item) => {
        const score = scores.get(item.id)
        const draft = drafts[item.id]
        const canEdit = editable
        const errorId = `${id}-error-${item.id}`
        return <div className="students-academic__item" key={item.id}>
          <div><strong>{item.title}</strong>
            <small>{item.source_type === 'MANUAL' ? 'Manual' : item.source_type === 'MODULE_ACTIVITY' ? 'Module activity' : 'Attendance'} · {item.points_possible} points</small>
            {draft ? <small className="students-score-unsaved">Unsaved edit</small> : null}
          </div>
          {canEdit ? <label className="admin-field students-score-field">
            <span>Score</span>
            <input type="number" min="0" max={item.points_possible} step="0.01" inputMode="decimal" disabled={busy}
              aria-label={`Score for ${item.title}`} aria-invalid={Boolean(errors[item.id])}
              aria-describedby={errors[item.id] ? errorId : undefined} value={draft?.value ?? score?.raw_score ?? ''}
              onChange={(event) => editScore(item, score, event.target.value)} />
            {errors[item.id] ? <small className="students-score-error" id={errorId}>{errors[item.id]}</small> : null}
          </label> : <span>{savedScoreLabel(score)}</span>}
          {editable ? <Link aria-label={`Open score workflow for ${item.title}`}
            to={`/admin/gradebook?schedule=${schedule}&student=${student}&period=${group.grading_period}&category=${group.id}&item=${item.id}`}>Score options</Link> : null}
        </div>
      })}
    </section>)}

    {draftIds.length || feedback ? <div className="students-save-bar" role="region" aria-label="Score changes">
      {draftIds.length ? <>
        <div className="students-save-bar__count" role="status">
          <strong>{draftIds.length} unsaved {draftIds.length === 1 ? 'score' : 'scores'}</strong>
          {hiddenDrafts ? <span>{hiddenDrafts} {hiddenDrafts === 1 ? 'edit' : 'edits'} outside current filters</span> : null}
        </div>
        <div className="students-academic__actions">
          <button type="button" className="button button--primary" disabled={busy || !editable || conflictIds.length > 0} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save scores'}
          </button>
          <button type="button" className="button button--secondary" disabled={busy} onClick={discardAll}>Discard changes</button>
        </div>
      </> : null}
      {feedback ? <p className={`students-score-feedback${feedback.kind === 'error' ? ' students-score-feedback--error' : ''}`}
        role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.text}</p> : null}
      {conflictIds.length ? <button className="button button--secondary" type="button" onClick={() => conflictPanel.current?.focus()}>Go to conflicting scores</button> : null}
      {invisibleErrors ? <button className="button button--secondary" type="button" onClick={resetFilters}>Show scores with errors</button> : null}
    </div> : null}
  </section>
}

function withoutItem<T>(entries: Record<number, T>, itemId: number) {
  if (!(itemId in entries)) return entries
  const next = { ...entries }
  delete next[itemId]
  return next
}
