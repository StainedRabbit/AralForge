import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import type { AuthedRequest, LearningContextMetadata, RouteData } from '../app/types'
import { ActivityCard } from '../components/cards'
import { Icon } from '../components/Icon'
import { LessonExampleCards } from '../components/LessonExampleCards'
import { LessonMainActivityPanel } from '../components/LessonMainActivityPanel'
import { RichLessonText } from '../components/RichLessonText'
import { NotFoundState, Page, PageHeader } from '../components/ui'
import { useActiveLessonSection } from '../hooks/useActiveLessonSection'
import type { ModuleLesson, ModuleTopic } from '../types'
import { toErrorMessage } from '../utils/format'
import { requestTopicPdfDownload } from '../utils/topicPdf'
import {
  getLessonResumeTarget,
  getLessonSections,
  lessonResumeActionLabel,
  lessonSectionId,
  lessonsForTopic,
  topicsForModule,
} from '../utils/modules'
import type { LessonResumeTarget } from '../utils/modules'
import {
  hasActiveModuleAccess,
  moduleAccessLabel,
} from '../utils/student'

function withLearningContext(
  values: Record<string, string>,
  context: LearningContextMetadata | null,
) {
  return {
    ...values,
    ...(context?.context_type === 'CLASS' && context.schedule
      ? { schedule: String(context.schedule) }
      : context?.context_type === 'PERSONAL'
        ? { context: 'PERSONAL' }
        : {}),
  }
}

export function ModuleDetailPage({
  api,
  data,
  refresh,
}: {
  api: AuthedRequest
  data: RouteData
  refresh: () => Promise<void>
}) {
  const { moduleId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const viewedLessonIds = useRef(new Set<number>())
  const [progressMessage, setProgressMessage] = useState('')
  const [savingProgress, setSavingProgress] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [topicPdfBusy, setTopicPdfBusy] = useState(false)
  const [topicPdfMessage, setTopicPdfMessage] = useState('')
  const module = data.modules.find((item) => item.id === Number(moduleId))
  const topics = topicsForModule(data.moduleTopics, module?.id ?? null).filter(
    (topic) => topic.is_published,
  )
  const publishedLessons = topics.flatMap((topic) =>
    lessonsForTopic(data.moduleLessons, topic.id).filter(
      (lesson) => lesson.is_published,
    ),
  )
  const requestedTopicId = Number(searchParams.get('topic')) || null
  const requestedLessonId = Number(searchParams.get('lesson')) || null
  const learningContext = data.learningContext
  const scheduleId = learningContext?.schedule ?? null
  const contextType = learningContext?.context_type ?? null
  const contextQuery = contextType === 'CLASS' && scheduleId
    ? `?schedule=${scheduleId}`
    : contextType === 'PERSONAL'
      ? '?context=PERSONAL'
      : ''
  const selectedLesson =
    publishedLessons.find((lesson) => lesson.id === requestedLessonId) ?? null
  const selectedTopic =
    (selectedLesson
      ? topics.find((topic) => topic.id === selectedLesson.topic)
      : topics.find((topic) => topic.id === requestedTopicId)) ?? null
  const focusModeActive = focusMode && Boolean(selectedLesson)

  useEffect(() => {
    document.body.classList.toggle('student-focus-active', focusModeActive)
    return () => document.body.classList.remove('student-focus-active')
  }, [focusModeActive])
  const currentUserId = data.currentUser?.id ?? null
  const studentLessonProgress = useMemo(
    () =>
      data.lessonProgress.filter(
        (progress) => !currentUserId || progress.student === currentUserId,
      ),
    [currentUserId, data.lessonProgress],
  )
  const selectedProgress = selectedLesson
    ? studentLessonProgress.find((progress) => progress.lesson === selectedLesson.id) ?? null
    : null
  const completedLessonIds = new Set(
    studentLessonProgress
      .filter((progress) => progress.completed_at)
      .map((progress) => progress.lesson),
  )
  const startedLessonIds = new Set(
    studentLessonProgress.map((progress) => progress.lesson),
  )
  const resumeTarget = getLessonResumeTarget(
    publishedLessons,
    data.lessonProgress,
    {
      currentUserId,
      isAccessible: Boolean(module?.is_accessible),
    },
  )
  const completedCount = publishedLessons.filter((lesson) =>
    completedLessonIds.has(lesson.id),
  ).length
  const completionPercent = publishedLessons.length
    ? Math.round((completedCount / publishedLessons.length) * 100)
    : 0

  useEffect(() => {
    if (!selectedLesson || requestedTopicId === selectedLesson.topic) {
      return
    }
    const nextParams = new URLSearchParams(searchParams)
    nextParams.set('topic', String(selectedLesson.topic))
    setSearchParams(nextParams, { replace: true })
  }, [
    requestedTopicId,
    searchParams,
    selectedLesson,
    setSearchParams,
  ])

  useEffect(() => {
    if (
      !selectedLesson ||
      !currentUserId ||
      !contextType ||
      !contextQuery ||
      viewedLessonIds.current.has(selectedLesson.id)
    ) {
      return
    }

    const progress = data.lessonProgress.find(
      (item) =>
        item.lesson === selectedLesson.id && item.student === currentUserId,
    )
    const timer = window.setTimeout(async () => {
      if (viewedLessonIds.current.has(selectedLesson.id)) {
        return
      }
      viewedLessonIds.current.add(selectedLesson.id)
      try {
        if (progress) {
          await api(`/modules/lesson-progress/${progress.id}/${contextQuery}`, {
            body: JSON.stringify({}),
            method: 'PATCH',
          })
        } else {
          await api('/modules/lesson-progress/', {
            body: JSON.stringify({
              context_type: contextType,
              lesson: selectedLesson.id,
              schedule: scheduleId,
              student: currentUserId,
            }),
            method: 'POST',
          })
        }
        await refresh()
      } catch (caughtError) {
        viewedLessonIds.current.delete(selectedLesson.id)
        setProgressMessage(toErrorMessage(caughtError))
      }
    }, 0)

    return () => window.clearTimeout(timer)
  }, [api, contextQuery, contextType, currentUserId, data.lessonProgress, refresh, scheduleId, selectedLesson])

  async function toggleLessonComplete() {
    if (!selectedLesson || !currentUserId || !contextType || !contextQuery) {
      setProgressMessage('Choose a class or Personal Study context before updating lesson progress.')
      return
    }

    setSavingProgress(true)
    setProgressMessage('')
    try {
      const completedAt = selectedProgress?.completed_at
        ? null
        : new Date().toISOString()
      if (selectedProgress) {
        await api(`/modules/lesson-progress/${selectedProgress.id}/${contextQuery}`, {
          body: JSON.stringify({ completed_at: completedAt }),
          method: 'PATCH',
        })
      } else {
        await api('/modules/lesson-progress/', {
          body: JSON.stringify({
            completed_at: completedAt,
            context_type: contextType,
            lesson: selectedLesson.id,
            schedule: scheduleId,
            student: currentUserId,
          }),
          method: 'POST',
        })
      }
      await refresh()
    } catch (caughtError) {
      setProgressMessage(toErrorMessage(caughtError))
    } finally {
      setSavingProgress(false)
    }
  }

  function openLesson(lesson: ModuleLesson) {
    setFocusMode(false)
    setSearchParams(withLearningContext({
      lesson: String(lesson.id),
      topic: String(lesson.topic),
    }, learningContext))
  }

  function openTopic(topic: ModuleTopic) {
    setFocusMode(false)
    setSearchParams(withLearningContext({ topic: String(topic.id) }, learningContext))
  }

  async function downloadTopicPdf(topic: ModuleTopic) {
    setTopicPdfBusy(true)
    setTopicPdfMessage('')
    try {
      const blob = await requestTopicPdfDownload(api, topic.id, {
        onStatus: setTopicPdfMessage,
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${topic.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'topic'}.pdf`
      link.click()
      URL.revokeObjectURL(url)
      setTopicPdfMessage('')
    } catch (error) {
      setTopicPdfMessage(toErrorMessage(error))
    } finally {
      setTopicPdfBusy(false)
    }
  }

  function openContents() {
    setFocusMode(false)
    setSearchParams(withLearningContext({}, learningContext))
  }

  if (!module) {
    return (
      <Page>
        <NotFoundState
          message="This module is not available for your active classes."
          to="/modules"
        />
      </Page>
    )
  }

  if (!hasActiveModuleAccess(data, module)) {
    return (
      <Page>
        <PageHeader
          eyebrow="Module access"
          title={module.title}
          description={module.description || 'Learning module'}
        />
        <LockedModuleDetail />
      </Page>
    )
  }

  if (!learningContext) {
    return (
      <Page>
        <NotFoundState
          message="Choose an active class or Personal Study before opening this module."
          to="/modules"
        />
      </Page>
    )
  }

  const moduleSubjectIds = Array.from(
    new Set([
      ...(module.subject ? [module.subject] : []),
      ...module.subjects,
    ]),
  )
  const subjects = moduleSubjectIds
    .map((id) => data.subjects.find((subject) => subject.id === id))
    .filter(Boolean)

  return (
    <Page>
      <PageHeader
        eyebrow={subjects.map((subject) => subject?.code).join(' / ') || 'Module'}
        title={module.title}
        description={module.description || 'Learning module'}
        actions={
          <>
            <span className={module.is_accessible ? 'status-pill status-pill--success' : 'status-pill'}>
              <Icon name="shield" />
              {moduleAccessLabel(data, module)}
            </span>
            {selectedTopic ? (
              <button
                className="button button--secondary"
                onClick={openContents}
                type="button"
              >
                <Icon name="module" />
                <span>Module Contents</span>
              </button>
            ) : null}
          </>
        }
      />

      {selectedLesson && selectedTopic ? (
        <StudentLessonReader
          api={api}
          apiMessage={progressMessage}
          completed={Boolean(selectedProgress?.completed_at)}
          completedLessonIds={completedLessonIds}
          data={data}
          focusMode={focusMode}
          lesson={selectedLesson}
          onDownloadTopicPdf={() => void downloadTopicPdf(selectedTopic)}
          onOpenContents={openContents}
          onOpenTopic={() => openTopic(selectedTopic)}
          onSelectLesson={openLesson}
          onToggleFocusMode={setFocusMode}
          onToggleComplete={toggleLessonComplete}
          publishedLessons={publishedLessons}
          refresh={refresh}
          savingProgress={savingProgress}
          startedLessonIds={startedLessonIds}
          topic={selectedTopic}
          topicPdfBusy={topicPdfBusy}
          topicPdfMessage={topicPdfMessage}
          topicLessons={lessonsForTopic(data.moduleLessons, selectedTopic.id).filter(
            (lesson) => lesson.is_published,
          )}
        />
      ) : selectedTopic ? (
        <TopicOverview
          completedLessonIds={completedLessonIds}
          data={data}
          onOpenContents={openContents}
          onOpenLesson={openLesson}
          onDownloadTopicPdf={() => void downloadTopicPdf(selectedTopic)}
          startedLessonIds={startedLessonIds}
          topicPdfBusy={topicPdfBusy}
          topicPdfMessage={topicPdfMessage}
          topic={selectedTopic}
        />
      ) : (
        <ModuleContents
          completedLessonIds={completedLessonIds}
          completionPercent={completionPercent}
          data={data}
          moduleOverview={module.lesson_overview}
          moduleOutcomes={module.learning_objectives}
          onOpenLesson={openLesson}
          onOpenTopic={openTopic}
          resumeTarget={resumeTarget}
          startedLessonIds={startedLessonIds}
          topics={topics}
        />
      )}
    </Page>
  )
}
function LockedModuleDetail() {
  return (
    <section className="locked-module-detail section-block">
      <span className="locked-module-summary__icon">
        <Icon name="shield" />
      </span>
      <div>
        <p className="eyebrow">Module access</p>
        <h2>This module is locked</h2>
        <p>
          Ask your teacher to activate access to online lessons, progress, and Main
          Activities.
        </p>
      </div>
    </section>
  )
}

function ModuleContents({
  completedLessonIds,
  completionPercent,
  data,
  moduleOutcomes,
  moduleOverview,
  onOpenLesson,
  onOpenTopic,
  resumeTarget,
  startedLessonIds,
  topics,
}: {
  completedLessonIds: Set<number>
  completionPercent: number
  data: RouteData
  moduleOutcomes: string
  moduleOverview: string
  onOpenLesson: (lesson: ModuleLesson) => void
  onOpenTopic: (topic: ModuleTopic) => void
  resumeTarget: LessonResumeTarget | null
  startedLessonIds: Set<number>
  topics: ModuleTopic[]
}) {
  return (
    <div className="student-module-contents">
      <section className="student-module-overview section-block">
        <div className="student-module-overview__header">
          <div>
            <p className="eyebrow">Complete digital module</p>
            <h2>Module Contents</h2>
            <p>{moduleOverview || 'Explore the competency topics and lessons in curriculum order.'}</p>
          </div>
          {resumeTarget ? (
            <button className="button button--primary lesson-resume-action" onClick={() => onOpenLesson(resumeTarget.lesson)} type="button">
              <Icon name="arrow-right" />
              <span className="lesson-resume-action__copy">
                <strong>{lessonResumeActionLabel(resumeTarget.mode)}</strong>
                <small>{resumeTarget.lesson.title}</small>
              </span>
            </button>
          ) : null}
        </div>
        <div className="student-module-progress">
          <div>
            <strong>{completionPercent}% complete</strong>
            <span>{topics.length} competency topic{topics.length === 1 ? '' : 's'}</span>
          </div>
          <span
            aria-label="Module completion"
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={completionPercent}
            className="student-module-progress__track"
            role="progressbar"
          >
            <span style={{ width: `${completionPercent}%` }} />
          </span>
        </div>
        {moduleOutcomes ? (
          <details className="student-module-outcomes">
            <summary>Overall learning outcomes</summary>
            <RichLessonText value={moduleOutcomes} />
          </details>
        ) : null}
      </section>

      <div className="student-topic-chapters">
        {topics.map((topic, topicIndex) => {
          const lessons = lessonsForTopic(data.moduleLessons, topic.id).filter(
            (lesson) => lesson.is_published,
          )
          const topicCompleted = lessons.filter((lesson) =>
            completedLessonIds.has(lesson.id),
          ).length
          return (
            <section className="student-topic-chapter" key={topic.id}>
              <div className="student-topic-chapter__header">
                <span>{String(topicIndex + 1).padStart(2, '0')}</span>
                <div>
                  <p>{topic.unit || topic.competency_code || 'Competency topic'}</p>
                  <h2>{topic.title}</h2>
                  <RichLessonText value={topic.overview} />
                </div>
                <small>{topicCompleted}/{lessons.length} lessons</small>
              </div>
              {topic.essential_question ? (
                <div className="student-topic-question">
                  <strong>Essential Question</strong>
                  <p>{topic.essential_question}</p>
                </div>
              ) : null}
              <div className="student-topic-lesson-list">
                {lessons.map((lesson) => (
                  <button key={lesson.id} onClick={() => onOpenLesson(lesson)} type="button">
                    <span className={completedLessonIds.has(lesson.id) ? 'complete' : ''}>
                      <Icon name={completedLessonIds.has(lesson.id) ? 'check' : 'book'} />
                    </span>
                    <div>
                      <strong>{lesson.title}</strong>
                      <small>
                        {completedLessonIds.has(lesson.id)
                          ? 'Completed'
                          : startedLessonIds.has(lesson.id)
                            ? 'In progress'
                            : 'Not started'}
                      </small>
                    </div>
                    <Icon name="arrow-right" />
                  </button>
                ))}
              </div>
              <button
                className="student-topic-open"
                onClick={() => onOpenTopic(topic)}
                type="button"
              >
                <span>View topic overview</span>
                <Icon name="arrow-right" />
              </button>
              {(topic.performance_task || topic.success_criteria) ? (
                <details className="student-topic-task">
                  <summary>Topic performance task</summary>
                  {topic.performance_task ? <RichLessonText value={topic.performance_task} /> : null}
                  {topic.success_criteria ? (
                    <>
                      <h3>Success Criteria</h3>
                      <RichLessonText value={topic.success_criteria} />
                    </>
                  ) : null}
                </details>
              ) : null}
            </section>
          )
        })}
      </div>
    </div>
  )
}

function TopicOverview({
  completedLessonIds,
  data,
  onDownloadTopicPdf,
  onOpenContents,
  onOpenLesson,
  startedLessonIds,
  topicPdfBusy,
  topicPdfMessage,
  topic,
}: {
  completedLessonIds: Set<number>
  data: RouteData
  onDownloadTopicPdf: () => void
  onOpenContents: () => void
  onOpenLesson: (lesson: ModuleLesson) => void
  startedLessonIds: Set<number>
  topicPdfBusy: boolean
  topicPdfMessage: string
  topic: ModuleTopic
}) {
  const lessons = lessonsForTopic(data.moduleLessons, topic.id).filter(
    (lesson) => lesson.is_published,
  )
  const completedCount = lessons.filter((lesson) =>
    completedLessonIds.has(lesson.id),
  ).length
  const topicPercent = lessons.length
    ? Math.round((completedCount / lessons.length) * 100)
    : 0
  const resumeTarget = getLessonResumeTarget(
    lessons,
    data.lessonProgress,
    {
      currentUserId: data.currentUser?.id ?? null,
      isAccessible: true,
    },
  )

  return (
    <div className="student-topic-overview">
      <section className="student-topic-overview__hero section-block">
        <div className="student-topic-overview__breadcrumbs">
          <button onClick={onOpenContents} type="button">
            <Icon name="module" />
            <span>Module Contents</span>
          </button>
          <span>/</span>
          <strong>Topic {topic.order}</strong>
        </div>
        <div className="student-topic-overview__heading">
          <div>
            <p className="eyebrow">{topic.unit || topic.competency_code || 'Competency topic'}</p>
            <h2>{topic.title}</h2>
            <RichLessonText value={topic.overview} />
          </div>
          <div className="student-lesson-context__actions">
            <button
              className="button button--secondary"
              disabled={topicPdfBusy}
              onClick={onDownloadTopicPdf}
              type="button"
            >
              <Icon name="file" />
              <span>{topicPdfBusy ? 'Preparing PDF...' : 'Download Topic PDF'}</span>
            </button>
            {resumeTarget ? (
              <button
                className="button button--primary lesson-resume-action"
                onClick={() => onOpenLesson(resumeTarget.lesson)}
                type="button"
              >
                <Icon name="arrow-right" />
                <span className="lesson-resume-action__copy">
                  <strong>{lessonResumeActionLabel(resumeTarget.mode)}</strong>
                  <small>{resumeTarget.lesson.title}</small>
                </span>
              </button>
            ) : null}
            {topicPdfMessage ? <small aria-live="polite" role="status">{topicPdfMessage}</small> : null}
          </div>
        </div>
        <div className="student-module-progress">
          <div>
            <strong>{topicPercent}% complete</strong>
            <span>{completedCount} of {lessons.length} lessons completed</span>
          </div>
          <span
            aria-label="Topic completion"
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={topicPercent}
            className="student-module-progress__track"
            role="progressbar"
          >
            <span style={{ width: `${topicPercent}%` }} />
          </span>
        </div>
      </section>

      <section className="student-topic-framework section-block">
        {topic.essential_question ? (
          <TopicContext
            label="Essential Question"
            value={topic.essential_question}
          />
        ) : null}
        {topic.enduring_understanding ? (
          <TopicContext
            label="Enduring Understanding"
            value={topic.enduring_understanding}
          />
        ) : null}
        {topic.performance_task ? (
          <TopicContext label="Performance Task" value={topic.performance_task} />
        ) : null}
        {topic.success_criteria ? (
          <TopicContext label="Success Criteria" value={topic.success_criteria} />
        ) : null}
      </section>

      <section className="student-topic-lessons section-block">
        <div className="student-topic-lessons__header">
          <div>
            <p className="eyebrow">Learning sequence</p>
            <h2>Lessons</h2>
          </div>
          <span>{lessons.length} lesson{lessons.length === 1 ? '' : 's'}</span>
        </div>
        <div className="student-topic-lesson-list">
          {lessons.map((lesson) => {
            const completed = completedLessonIds.has(lesson.id)
            return (
              <button
                key={lesson.id}
                onClick={() => onOpenLesson(lesson)}
                type="button"
              >
                <span className={completed ? 'complete' : ''}>
                  <Icon name={completed ? 'check' : 'book'} />
                </span>
                <div>
                  <small>Lesson {lesson.order}</small>
                  <strong>{lesson.title}</strong>
                  <small>
                    {completed
                      ? 'Completed'
                      : startedLessonIds.has(lesson.id)
                        ? 'In progress'
                        : 'Not started'}
                  </small>
                </div>
                <Icon name="arrow-right" />
              </button>
            )
          })}
        </div>
      </section>

      <TopicActivities data={data} topic={topic} />
    </div>
  )
}

function TopicContext({ label, value }: { label: string; value: string }) {
  return (
    <article>
      <strong>{label}</strong>
      <RichLessonText value={value} />
    </article>
  )
}

function StudentLessonReader({
  api,
  apiMessage,
  completed,
  completedLessonIds,
  data,
  focusMode,
  lesson,
  onDownloadTopicPdf,
  onOpenContents,
  onOpenTopic,
  onSelectLesson,
  onToggleFocusMode,
  onToggleComplete,
  publishedLessons,
  refresh,
  savingProgress,
  startedLessonIds,
  topic,
  topicPdfBusy,
  topicPdfMessage,
  topicLessons,
}: {
  api: AuthedRequest
  apiMessage: string
  completed: boolean
  completedLessonIds: Set<number>
  data: RouteData
  focusMode: boolean
  lesson: ModuleLesson
  onDownloadTopicPdf: () => void
  onOpenContents: () => void
  onOpenTopic: () => void
  onSelectLesson: (lesson: ModuleLesson) => void
  onToggleFocusMode: (active: boolean) => void
  onToggleComplete: () => Promise<void>
  publishedLessons: ModuleLesson[]
  refresh: () => Promise<void>
  savingProgress: boolean
  startedLessonIds: Set<number>
  topic: ModuleTopic
  topicPdfBusy: boolean
  topicPdfMessage: string
  topicLessons: ModuleLesson[]
}) {
  const [sectionContainer, setSectionContainer] = useState<HTMLElement | null>(null)
  const lessonHeadingRef = useRef<HTMLElement | null>(null)
  const focusModeButtonRef = useRef<HTMLButtonElement | null>(null)
  const exitFocusModeButtonRef = useRef<HTMLButtonElement | null>(null)
  const module = data.modules.find((candidate) => candidate.id === topic.module)
  const lessonExamples = useMemo(
    () => data.lessonExamples.filter((example) => example.lesson === lesson.id),
    [data.lessonExamples, lesson.id],
  )
  const lessonSections = useMemo(
    () => getLessonSections(lesson, { hasStructuredExamples: lessonExamples.length > 0 }),
    [lesson, lessonExamples.length],
  )
  const mainActivity =
    data.activities.find(
      (activity) =>
        activity.lesson === lesson.id &&
        activity.activity_type === 'INTERACTIVE' &&
        activity.is_published,
    ) ?? null
  const mainActivityAttempts = useMemo(
    () =>
      mainActivity
        ? data.activityAttempts.filter((attempt) => attempt.activity === mainActivity.id)
        : [],
    [data.activityAttempts, mainActivity],
  )
  const submittedMainActivityAttempts = mainActivityAttempts.filter(
    (attempt) => attempt.status === 'SUBMITTED' || attempt.is_submitted,
  )
  const mainActivityState = mainActivity
    ? data.activityStates.find((state) => state.activity === mainActivity.id) ?? null
    : null
  const mainActivitySubmitted = Boolean(mainActivityState?.submitted_count)
  const mainActivityPassed = Boolean(mainActivityState?.passed)
  const mainActivityRequirementMet = Boolean(mainActivityState?.requirement_met)
  const mainActivityReviewUnlocked = Boolean(mainActivityState?.review_unlocked)
  const completionBlocked = Boolean(
    mainActivity && !mainActivityRequirementMet && !completed,
  )
  const challengeSection =
    lessonSections.find((section) => section.title === 'Challenge Task') ?? null
  const openMainActivityAttempt = mainActivityAttempts.find(
    (attempt) => attempt.id === mainActivityState?.active_attempt_id,
  )
  const attemptsRemaining = mainActivityState?.attempts_remaining ?? 0
  const quizSubmissionsClosed = Boolean(mainActivityState?.submissions_closed)
  const bestMainActivityAttempt = submittedMainActivityAttempts.find(
    (attempt) => attempt.id === mainActivityState?.best_attempt_id,
  ) ?? null
  const mainActivityStatus = mainActivity
    ? quizSubmissionsClosed
      ? 'Submissions closed'
      : mainActivityState?.paper_terminal
      ? 'Paper submitted'
      : mainActivityReviewUnlocked
      ? mainActivityState?.reset_applied && attemptsRemaining > 0
        ? 'Review unlocked · Retry available'
        : mainActivity.passing_score !== null && !mainActivityPassed
        ? 'Attempts completed'
        : 'Review unlocked'
      : openMainActivityAttempt
        ? 'In progress'
        : mainActivitySubmitted
          ? attemptsRemaining > 0
            ? 'Submitted - retry available'
            : 'Submitted'
          : 'Not started'
    : 'No Quiz'
  const challengeStatus = challengeSection
    ? mainActivity
      ? mainActivityReviewUnlocked
        ? 'Challenge unlocked'
        : 'Challenge locked'
      : 'Challenge available'
    : 'No challenge'
  const completeButtonLabel = savingProgress
    ? 'Saving...'
    : completed
      ? 'Mark Incomplete'
      : completionBlocked
        ? 'Finish Quiz first'
        : 'Mark Complete'
  const displayedLessonSections = useMemo(
    () =>
      mainActivity
        ? lessonSections.filter((section) => section.title !== 'Challenge Task')
        : lessonSections,
    [lessonSections, mainActivity],
  )
  const firstSupplementalSectionIndex = displayedLessonSections.findIndex(
    (section) =>
      section.title === 'Student Activities' ||
      section.title === 'Resources / References',
  )
  const mainActivityInsertionIndex = mainActivity
    ? firstSupplementalSectionIndex >= 0
      ? firstSupplementalSectionIndex
      : displayedLessonSections.length
    : -1
  const sectionIds = useMemo(
    () => displayedLessonSections.map((section) => lessonSectionId(section.title)),
    [displayedLessonSections],
  )
  const activeSectionId = useActiveLessonSection(sectionContainer, sectionIds)
  const lessonIndex = publishedLessons.findIndex((item) => item.id === lesson.id)
  const previousLesson = lessonIndex > 0 ? publishedLessons[lessonIndex - 1] : null
  const nextLesson =
    lessonIndex >= 0 && lessonIndex < publishedLessons.length - 1
      ? publishedLessons[lessonIndex + 1]
      : null

  function exitFocusMode() {
    onToggleFocusMode(false)
    window.requestAnimationFrame(() => focusModeButtonRef.current?.focus())
  }

  useEffect(() => {
    if (!focusMode) return

    function handleFocusModeKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onToggleFocusMode(false)
        window.requestAnimationFrame(() => focusModeButtonRef.current?.focus())
      }
    }

    window.addEventListener('keydown', handleFocusModeKeyDown)
    return () => window.removeEventListener('keydown', handleFocusModeKeyDown)
  }, [focusMode, onToggleFocusMode])

  useEffect(() => {
    if (!focusMode) return
    const frame = window.requestAnimationFrame(() => exitFocusModeButtonRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [focusMode])

  useEffect(() => {
    window.requestAnimationFrame(() => {
      const destination = window.location.hash === '#main-activity'
        ? document.getElementById('main-activity') ?? lessonHeadingRef.current
        : lessonHeadingRef.current
      destination?.scrollIntoView({
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
        block: 'start',
      })
    })
  }, [lesson.id])

  const mainActivityLessonBlock = mainActivity ? (
    <>
      <LessonMainActivityPanel
        activity={mainActivity}
        api={api}
        data={data}
        onSubmitted={refresh}
      />
      {challengeSection ? (
        mainActivityReviewUnlocked ? (
          <section
            className="lesson-content-section"
            id={lessonSectionId(challengeSection.title)}
          >
            <p className="eyebrow">Ready for Challenge</p>
            <h2>{challengeSection.title}</h2>
            <RichLessonText value={challengeSection.content} />
          </section>
        ) : (
          <section className="lesson-content-section lesson-content-section--locked">
            <p className="eyebrow">Challenge locked</p>
            <h2>Challenge Task</h2>
            <p>
              {mainActivity.passing_score !== null
                ? 'Review Answers unlocks after reaching the passing score or after all Quiz attempts are used.'
                : 'Review Answers unlocks after a full score or after all Quiz attempts are used.'}
            </p>
          </section>
        )
      ) : null}
    </>
  ) : null

  return (
    <div className="student-lesson-reader">
      {focusMode ? (
        <div className="student-focus-toolbar">
          <div>
            <span>Focus mode</span>
            <strong>{module?.title} / {topic.title} / Lesson {lesson.order}</strong>
          </div>
          <button className="button button--secondary button--compact" onClick={exitFocusMode} ref={exitFocusModeButtonRef} type="button">
            <Icon name="shrink" />
            <span>Exit focus mode</span>
          </button>
        </div>
      ) : null}
      <nav className="floating-lesson-nav floating-lesson-nav--top" aria-label="Module lesson navigation">
        <button
          aria-label={previousLesson ? `Previous lesson: ${previousLesson.title}` : 'No previous lesson'}
          disabled={!previousLesson}
          onClick={() => previousLesson && onSelectLesson(previousLesson)}
          type="button"
        >
          <Icon name="arrow-left" />
          <span><small>Previous</small><strong>{previousLesson?.title ?? 'First lesson'}</strong></span>
        </button>
        <span className="floating-lesson-nav__count">Lesson {lessonIndex + 1} of {publishedLessons.length}</span>
        <button
          aria-label={nextLesson ? `Next lesson: ${nextLesson.title}` : 'No next lesson'}
          disabled={!nextLesson}
          onClick={() => nextLesson && onSelectLesson(nextLesson)}
          type="button"
        >
          <span><small>Next</small><strong>{nextLesson?.title ?? 'Last lesson'}</strong></span>
          <Icon name="arrow-right" />
        </button>
      </nav>
      <section
        className="student-lesson-context section-block"
        id="selected-lesson"
        ref={lessonHeadingRef}
      >
        <div>
          <div className="student-lesson-breadcrumbs">
            <button onClick={onOpenContents} type="button">Module Contents</button>
            <span>/</span>
            <button onClick={onOpenTopic} type="button">{topic.title}</button>
          </div>
          <p className="eyebrow">Lesson {lesson.order}</p>
          <h2>{lesson.title}</h2>
          <p>{topic.essential_question || topic.overview}</p>
        </div>
        <div className="student-lesson-context__actions">
          <button
            className="button button--secondary"
            disabled={topicPdfBusy}
            onClick={onDownloadTopicPdf}
            type="button"
          >
            <Icon name="file" />
            <span>{topicPdfBusy ? 'Preparing PDF...' : 'Download Topic PDF'}</span>
          </button>
          {topicPdfMessage ? <small aria-live="polite" role="status">{topicPdfMessage}</small> : null}
          {!focusMode ? (
            <button
              className="button button--secondary"
              onClick={() => onToggleFocusMode(true)}
              ref={focusModeButtonRef}
              type="button"
            >
              <Icon name="expand" />
              <span>Focus mode</span>
            </button>
          ) : null}
          <button
            className={completed ? 'button button--secondary' : 'button button--primary'}
            disabled={savingProgress || completionBlocked}
            onClick={() => void onToggleComplete()}
            type="button"
          >
            <Icon name="check" />
            <span>{completeButtonLabel}</span>
          </button>
        </div>
      </section>
      {apiMessage ? <p className="admin-message">{apiMessage}</p> : null}
      {mainActivity ? (
        <section className="lesson-progress-status">
          <div>
            <p className="eyebrow">Quiz status</p>
            <h3>{mainActivityStatus}</h3>
            <p>
              {bestMainActivityAttempt
                ? `Best score: ${mainActivityState?.best_grade}% (${bestMainActivityAttempt.score}/${bestMainActivityAttempt.max_score}). `
                : ''}
              {quizSubmissionsClosed
                ? 'Online submissions are closed for your account.'
                : mainActivityReviewUnlocked
                ? mainActivity.passing_score !== null && !mainActivityPassed
                  ? 'All attempts are complete. Review the corrections; the passing score was not reached.'
                  : 'Review the answers, then try the optional challenge.'
                : attemptsRemaining > 0
                  ? `${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} remaining.`
                  : 'No attempts remaining.'}
            </p>
          </div>
          <div className="lesson-progress-status__actions">
            <span className={mainActivityReviewUnlocked ? 'status-pill status-pill--success' : 'status-pill'}>
              <Icon name={mainActivityReviewUnlocked ? 'check' : 'activity'} />
              {challengeStatus}
            </span>
            {mainActivityReviewUnlocked && challengeSection ? (
              <button
                className="button button--secondary button--compact"
                onClick={() => scrollToStudentSection(lessonSectionId(challengeSection.title))}
                type="button"
              >
                <Icon name="arrow-right" />
                <span>Go to Challenge</span>
              </button>
            ) : null}
          </div>
        </section>
      ) : null}
      <div className="module-lesson-strip" aria-label="Topic lessons">
        {topicLessons.map((topicLesson) => (
          <button
            className={[
              'module-lesson-chip',
              topicLesson.id === lesson.id ? 'active' : '',
              completedLessonIds.has(topicLesson.id) ? 'complete' : '',
            ].filter(Boolean).join(' ')}
            key={topicLesson.id}
            onClick={() => onSelectLesson(topicLesson)}
            type="button"
          >
            <span>Lesson {topicLesson.order || '-'}</span>
            <strong>{topicLesson.title}</strong>
            <small>
              {topicLesson.id === lesson.id
                ? 'Current'
                : completedLessonIds.has(topicLesson.id)
                  ? 'Completed'
                  : startedLessonIds.has(topicLesson.id)
                    ? 'In progress'
                    : 'Not started'}
            </small>
          </button>
        ))}
      </div>
      <article
        className="reading-panel student-lesson-material"
        ref={setSectionContainer}
      >
        {lessonSections.length ? (
          <nav className="lesson-section-nav" aria-label="Lesson sections">
            {displayedLessonSections.map((section) => {
              const sectionId = lessonSectionId(section.title)
              return (
                <button
                  aria-current={activeSectionId === sectionId ? 'location' : undefined}
                  className={activeSectionId === sectionId ? 'active' : ''}
                  key={section.title}
                  onClick={() => scrollToStudentSection(sectionId)}
                  type="button"
                >
                  {section.title}
                </button>
              )
            })}
          </nav>
        ) : null}
        {displayedLessonSections.map((section, index) => (
          <Fragment key={section.title}>
            {index === mainActivityInsertionIndex ? mainActivityLessonBlock : null}
            <section
              className="lesson-content-section"
              id={lessonSectionId(section.title)}
            >
              <h2>{section.title}</h2>
              {section.content.trim() ? <RichLessonText value={section.content} /> : null}
              {section.title === "Let's Look at Examples" ? (
                <LessonExampleCards examples={lessonExamples} />
              ) : null}
            </section>
          </Fragment>
        ))}
        {mainActivityInsertionIndex === displayedLessonSections.length
          ? mainActivityLessonBlock
          : null}
        <section className="student-lesson-completion">
          <div>
            <p className="eyebrow">Lesson progress</p>
            <h2>{completed ? 'Lesson completed' : 'Ready to finish?'}</h2>
            <p>
              {completed
                ? 'You can review this lesson anytime or continue to the next one.'
                : completionBlocked
                  ? 'Submit the Quiz first, then come back here to finish the lesson.'
                : mainActivityReviewUnlocked && challengeSection
                    ? 'The optional Challenge is unlocked. Review it or mark this lesson complete when ready.'
                    : 'Mark this lesson complete when you have finished the examples and practice.'}
            </p>
          </div>
          <button
            className={completed ? 'button button--secondary' : 'button button--primary'}
            disabled={savingProgress || completionBlocked}
            onClick={() => void onToggleComplete()}
            type="button"
          >
            <Icon name="check" />
            <span>{completeButtonLabel}</span>
          </button>
          {completionBlocked ? (
            <div className="student-lesson-completion__hint">
              <Icon name="warning" />
              <span>Submit the Quiz before marking this lesson complete.</span>
            </div>
          ) : null}
          {completed && nextLesson ? (
            <button
              className="button button--primary"
              onClick={() => onSelectLesson(nextLesson)}
              type="button"
            >
              <Icon name="arrow-right" />
              <span>Next Lesson</span>
            </button>
          ) : null}
        </section>
      </article>
      <nav className="student-lesson-bottom-paths" aria-label="Lesson paths">
        <button onClick={onOpenTopic} type="button">
          <Icon name="book" />
          <span>Back to Topic</span>
        </button>
        <button onClick={onOpenContents} type="button">
          <Icon name="module" />
          <span>Module Contents</span>
        </button>
      </nav>
      <TopicActivities data={data} topic={topic} />
    </div>
  )
}

function TopicActivities({
  data,
  topic,
}: {
  data: RouteData
  topic: ModuleTopic
}) {
  const activities = data.activities.filter(
    (activity) => activity.topic === topic.id && activity.is_published,
  )

  if (!activities.length) {
    return null
  }

  return (
    <section className="student-topic-work section-block">
      <div className="student-topic-work__header">
        <div>
          <p className="eyebrow">Practice and checks</p>
          <h2>Topic Work</h2>
        </div>
        <span>{activities.length} available</span>
      </div>
      {activities.length ? (
        <div className="student-topic-work__group">
          <h3>Activities</h3>
          <div className="activity-list">
            {activities.map((activity) => (
              <ActivityCard activity={activity} data={data} key={activity.id} />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}

function scrollToStudentSection(sectionId: string) {
  document.getElementById(sectionId)?.scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth',
    block: 'start',
  })
}
