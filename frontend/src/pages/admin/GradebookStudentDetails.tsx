import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AuthedRequest } from '../../app/types'
import type { FinalGrade, GradeCategory, GradeItem, PeriodGrade, StudentCategoryGrade, StudentGradeItemScore, SubjectGradingPolicy } from '../../types'
import { displayScore, toErrorMessage } from '../../utils/format'
import { gradePublicationPeriodLabel } from '../../utils/grades'

type StudentGrades = {
  period_grades: PeriodGrade[]; final_grades: FinalGrade[]; category_grades: StudentCategoryGrade[]
  grade_categories: GradeCategory[]; grade_items: GradeItem[]; grade_item_scores: StudentGradeItemScore[]
  grade_policy: SubjectGradingPolicy | null
}

export function GradebookStudentDetails({ api, schedule, student }: { api: AuthedRequest; schedule: number; student: number }) {
  const [open, setOpen] = useState(false)
  const grades = useQuery({
    queryKey: ['class-workspace', schedule, 'grades', student], enabled: open,
    queryFn: ({ signal }) => api<StudentGrades>(`/subjects/subject-schedules/${schedule}/workspace/?section=grades&student=${student}`, { signal }),
  })
  const data = grades.data
  const policy = data?.grade_policy
  const overall = data?.final_grades[0]
  const valuesByCategory = new Map(data?.category_grades.map((grade) => [grade.grade_category, grade]))
  const valuesByItem = new Map(data?.grade_item_scores.map((score) => [score.grade_item, score]))
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Grade calculation details</summary>
    {grades.isPending && open ? <p role="status">Loading this student's grades…</p> : null}
    {grades.isError ? <p role="alert">{toErrorMessage(grades.error)} <button type="button" onClick={() => void grades.refetch()}>Retry</button></p> : null}
    {data ? <>
      <p>Transmutation uses {policy?.transmutation_base ?? 60} plus {policy?.transmutation_scale ?? 40} times earned points divided by possible points.</p>
      <p>Overall grade weights are {policy?.prelim_weight ?? 25}% Prelim, {policy?.midterm_weight ?? 25}% Midterm, {policy?.prefinal_weight ?? 25}% Prefinal, and {policy?.final_weight ?? 25}% Final period.</p>
      <p><strong>Overall {displayScore(overall?.final_grade ?? null)}</strong>{overall?.withheld_reason ? ` · ${overall.withheld_reason}` : ''}</p>
      {data.period_grades.map((grade) => <section key={grade.id}>
        <h4>{gradePublicationPeriodLabel(grade.grading_period)} · {grade.completion_status === 'NOT_APPLICABLE' ? 'Not applicable' : displayScore(grade.raw_score)}</h4>
        {grade.withheld_reason ? <p>{grade.withheld_reason}</p> : null}
        <ul>{data.grade_categories.filter((category) => category.grading_period === grade.grading_period).map((category) => {
          const value = valuesByCategory.get(category.id)
          return <li key={category.id}>
            <strong>{category.name} ({category.weight}%)</strong>{' '}
            {value?.completion_status === 'COMPLETE' ? `· ${value.raw_score} of ${value.total_score} · ${value.transmuted_grade} transmuted · ${value.weighted_score} weighted` : value?.withheld_reason || '· No required scores recorded'}
            <ul>{data.grade_items.filter((item) => item.grade_category === category.id).map((item) => {
              const score = valuesByItem.get(item.id)
              return <li key={item.id}>{item.title} · {score?.status === 'EXCUSED' ? 'Excused' : score?.raw_score != null ? `${score.raw_score} of ${item.points_possible}` : 'Pending'}{item.is_required ? '' : ' · Optional'}</li>
            })}</ul>
          </li>
        })}</ul>
      </section>)}
    </> : null}
  </details>
}
