import { useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { asArray } from '../../api'
import type { AuthedRequest } from '../../app/types'
import type { ApiList, ApiPage, SchoolYearSemester, SubjectSchedule } from '../../types'
import { toErrorMessage } from '../../utils/format'

export function GradebookClassPicker({ api, select }: { api: AuthedRequest; select: (schedule: SubjectSchedule) => void }) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [status, setStatus] = useState('active')
  const terms = useQuery({
    queryKey: ['gradebook-picker-terms'], enabled: open,
    queryFn: ({ signal }) => api<ApiList<SchoolYearSemester>>('/subjects/school-year-semesters/?limit=100', { signal }),
  })
  const classes = useInfiniteQuery({
    queryKey: ['gradebook-class-picker', search, term, status], enabled: open, initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api<ApiPage<SubjectSchedule>>(`/subjects/subject-schedules/?${new URLSearchParams({
      search, term, status, limit: '20', offset: String(pageParam),
    })}`, { signal }),
    getNextPageParam: (page, pages) => page.next ? pages.reduce((count, item) => count + item.results.length, 0) : undefined,
  })
  return <details className="section-block" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Find a class</summary>
    {open ? <>
      <div className="admin-inline-form">
        <label className="admin-field"><span>Class search</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <label className="admin-field"><span>Term</span><select value={term} onChange={(event) => setTerm(event.target.value)}><option value="">All terms</option>{asArray(terms.data ?? []).map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}</select></label>
        <label className="admin-field"><span>Class status</span><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="active">Active</option><option value="archived">Archived</option></select></label>
      </div>
      {classes.isPending ? <p role="status">Finding classes…</p> : null}
      {classes.isError ? <p role="alert">{toErrorMessage(classes.error)} <button type="button" onClick={() => void classes.refetch()}>Retry</button></p> : null}
      {classes.data ? <>
        <ul>{classes.data.pages.flatMap((page) => page.results).map((schedule) => <li key={schedule.id}>
          <button type="button" onClick={() => { select(schedule); setOpen(false) }}>{schedule.subject_code} · {schedule.section || 'No section'} · {schedule.term_name}</button>
        </li>)}</ul>
        {!classes.data.pages[0]?.count ? <p>No classes match these filters.</p> : null}
        {classes.hasNextPage ? <button className="button button--secondary" type="button" disabled={classes.isFetchingNextPage} onClick={() => void classes.fetchNextPage()}>Load more classes</button> : null}
      </> : null}
    </> : null}
  </details>
}
