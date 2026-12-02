import { expect, test, type Page } from '@playwright/test'

async function signIn(page: Page) {
  await page.goto('/admin')
  await page.getByLabel('Student number').fill('e2e-teacher')
  await page.getByLabel('Password', { exact: true }).fill('e2e-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL(/\/admin(?:\/)?$/)
  await expect(page.getByRole('heading', { name: /Welcome back/ })).toBeVisible()
}

async function findWorkflowLesson(page: Page) {
  return page.evaluate(async () => {
    const headers = { Authorization: `Bearer ${window.__ARALFORGE_E2E_ACCESS_TOKEN__}` }
    const load = async (path: string) => {
      const rows = []
      let next: string | null = `http://127.0.0.1:8001/api${path}`
      while (next) {
        const response = await fetch(next, { headers })
        const payload = await response.json()
        if (Array.isArray(payload)) return payload
        rows.push(...payload.results)
        next = payload.next
      }
      return rows
    }
    const [modules, topics, lessons] = await Promise.all([
      load('/modules/modules/?limit=100'),
      load('/modules/topics/?limit=100'),
      load('/modules/lessons/?limit=100'),
    ])
    const module = modules.find(
      (candidate: { title: string }) => candidate.title === 'E2E Quiz Workflow',
    )
    const topic = topics.find((candidate: { module: number }) => candidate.module === module?.id)
    const lesson = lessons.find(
      (candidate: { topic: number; title: string }) =>
        candidate.topic === topic?.id && candidate.title === 'Quiz Workflow Lesson',
    )
    return { lesson: lesson?.id, module: module?.id, topic: topic?.id }
  })
}

test('verifies Quiz links after HTML gateway errors and preserves selections when verification fails', async ({ page }) => {
  await signIn(page)
  const target = await findWorkflowLesson(page)
  expect(target).toEqual({ lesson: expect.any(Number), module: expect.any(Number), topic: expect.any(Number) })

  const partialFixture = await page.evaluate(async (lessonId) => {
    const headers = { Authorization: `Bearer ${window.__ARALFORGE_E2E_ACCESS_TOKEN__}` }
    const activityResponse = await fetch('http://127.0.0.1:8001/api/modules/activities/?limit=100', { headers })
    const activities = await activityResponse.json()
    const activity = activities.results.find((candidate: { lesson: number }) => candidate.lesson === lessonId)
    const itemsResponse = await fetch('http://127.0.0.1:8001/api/grades/items/?limit=100', { headers })
    const items = await itemsResponse.json()
    for (const item of items.results.filter((candidate: { module_activity: number }) => candidate.module_activity === activity.id)) {
      const response = await fetch(`http://127.0.0.1:8001/api/grades/items/${item.id}/`, { headers, method: 'DELETE' })
      if (!response.ok) throw new Error('Could not reset Quiz links for gateway error test.')
    }
    const workspaceResponse = await fetch(
      `http://127.0.0.1:8001/api/modules/activities/${activity.id}/grading-workspace/`,
      { headers },
    )
    const workspace = await workspaceResponse.json()
    const schedules = [...workspace.schedules]
    const assignments = schedules.slice(0, 3).map((schedule: { id: number; subject: number }) => {
      const category = workspace.grade_categories.find((candidate: {
        subject: number
        category: string
        grading_period: string
      }) => candidate.subject === schedule.subject && candidate.category === 'QUIZ' && candidate.grading_period === 'PRELIM')
      if (!category) throw new Error('Could not find the Quiz workflow category.')
      return { schedule: schedule.id, grade_category: category.id }
    })
    const assignResponse = await fetch('http://127.0.0.1:8001/api/grades/items/assign-main-activity/', {
      body: JSON.stringify({ module_activity: activity.id, assignments }),
      headers: { ...headers, 'Content-Type': 'application/json' },
      method: 'POST',
    })
    if (!assignResponse.ok) throw new Error('Could not seed existing Quiz links for gateway error test.')
    return {
      missingClassLabels: schedules.slice(3).map((schedule: { subject_code: string; section: string }) =>
        `${schedule.subject_code} ${schedule.section}`,
      ),
      missingScheduleIds: schedules.slice(3).map((schedule: { id: number }) => schedule.id),
    }
  }, target.lesson)
  expect(partialFixture.missingScheduleIds).toHaveLength(2)

  let assignmentRequest = 0
  let failVerification = false
  let linkVerificationRequest = 0
  const gatewayHtml = '<!DOCTYPE html><html><title>502: Bad gateway</title><body>Origin unavailable</body></html>'
  await page.route('**/api/grades/items/assign-main-activity/', async (route) => {
    assignmentRequest += 1
    const body = route.request().postDataJSON() as {
      module_activity: number
      assignments: Array<{ schedule: number; grade_category: number }>
    }
    expect(body.assignments.map((assignment) => assignment.schedule)).toEqual(
      assignmentRequest === 1
        ? partialFixture.missingScheduleIds
        : [partialFixture.missingScheduleIds[1]],
    )
    if (assignmentRequest === 1) body.assignments = body.assignments.slice(0, 1)
    const upstream = await route.fetch({ postData: JSON.stringify(body) })
    expect(upstream.status()).toBe(200)
    if (assignmentRequest === 2) failVerification = true
    await route.fulfill({ status: 502, contentType: 'text/html', body: gatewayHtml })
  })
  await page.route(/\/api\/modules\/activities\/\d+\/grading-workspace\//, async (route) => {
    if (new URL(route.request().url()).searchParams.get('view') === 'links') {
      linkVerificationRequest += 1
    }
    if (failVerification && new URL(route.request().url()).searchParams.get('view') === 'links') {
      await route.fulfill({ status: 502, contentType: 'text/html', body: gatewayHtml })
    } else {
      await route.continue()
    }
  })

  await page.goto(`/admin/modules/${target.module}/topics/${target.topic}/lessons/${target.lesson}/edit`)
  const editor = page.locator('#lesson-editor-main-activity')
  await editor.getByRole('button', { name: /^Grading/ }).click()
  const rows = editor.locator('.activity-grading-row')
  await expect(rows).toHaveCount(5)
  await expect(editor.getByText('Linked', { exact: true })).toHaveCount(3)
  await expect(editor.getByText('Not linked', { exact: true })).toHaveCount(2)
  await editor.getByRole('button', { name: 'Select all' }).click()
  const apply = editor.getByRole('button', { name: 'Apply selected assignments' })

  await apply.click()
  await expect(editor.getByRole('status')).toContainText('Verification found 1 of 2 selected class links')
  await expect(editor.getByRole('status')).toContainText(partialFixture.missingClassLabels[1])
  await expect(editor.getByRole('status')).not.toContainText('<!DOCTYPE html>')
  expect(assignmentRequest).toBe(1)
  for (let index = 0; index < 5; index += 1) {
    await expect(rows.nth(index).getByRole('checkbox')).toBeChecked()
  }
  await expect(editor.getByText('Not linked', { exact: true })).toHaveCount(1)

  await apply.click()
  await expect(editor.getByRole('status')).toContainText('Unable to verify the class links')
  await expect(editor.getByRole('heading', { name: 'Count this Quiz in the gradebook' })).toBeVisible()
  for (let index = 0; index < 5; index += 1) {
    await expect(rows.nth(index).getByRole('checkbox')).toBeChecked()
  }
  await expect(apply).toBeDisabled()
  await expect(editor.getByRole('button', { name: 'Retry verification' })).toBeEnabled()
  expect(assignmentRequest).toBe(2)
  expect(linkVerificationRequest).toBe(2)

  failVerification = false
  await editor.getByRole('button', { name: 'Retry verification' }).click()
  await expect(editor.getByRole('status')).toContainText('Verification confirms all 1 selected class links are saved.')
  await expect(apply).toBeEnabled()
  await expect(editor.getByRole('link', { name: 'Open Gradebook' })).toHaveCount(5)
  expect(assignmentRequest).toBe(2)
  expect(linkVerificationRequest).toBe(3)

  await apply.click()
  await expect(editor.getByRole('status')).toContainText('Selected classes already have the requested Quiz categories.')
  expect(assignmentRequest).toBe(2)
})

test('copies the Quiz structured-import example without changing the draft', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:4173' })
  await signIn(page)
  const target = await findWorkflowLesson(page)
  expect(target).toEqual({ lesson: expect.any(Number), module: expect.any(Number), topic: expect.any(Number) })

  await page.goto(`/admin/modules/${target.module}/topics/${target.topic}/lessons/${target.lesson}/edit`)
  const editor = page.locator('#lesson-editor-main-activity')
  await editor.getByRole('button', { name: 'Import', exact: true }).click()
  const importText = editor.getByRole('textbox')
  await importText.fill('MCQ: Keep this draft unchanged')

  await editor.getByRole('button', { name: 'Copy Example MD' }).click()
  await expect(editor.getByText('Example Markdown copied.', { exact: true })).toBeVisible()
  await expect(importText).toHaveValue('MCQ: Keep this draft unchanged')
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toContain('MCQ:')
  expect(copied).toContain('TF:')
  expect(copied).toContain('FILL:')
  expect(copied).toContain('ORDER:')
  expect(copied).toContain('MATCH:')
  expect(copied).toContain('CODE:')

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('Clipboard unavailable') } },
    })
  })
  await editor.getByRole('button', { name: 'Copy Example MD' }).click()
  await expect(editor.getByText('Copy failed. You can still download the example MD.', { exact: true })).toBeVisible()
  await expect(importText).toHaveValue('MCQ: Keep this draft unchanged')
})

test('bulk links a Quiz and records score-only paper submissions', async ({ page }, testInfo) => {
  await signIn(page)

  const target = await page.evaluate(async () => {
    const headers = { Authorization: `Bearer ${window.__ARALFORGE_E2E_ACCESS_TOKEN__}` }
    const load = async (path: string) => {
      const rows = []
      let next: string | null = `http://127.0.0.1:8001/api${path}`
      while (next) {
        const response = await fetch(next, { headers })
        const payload = await response.json()
        if (Array.isArray(payload)) return payload
        rows.push(...payload.results)
        next = payload.next
      }
      return rows
    }
    const [modules, topics, lessons, activities] = await Promise.all([
      load('/modules/modules/'),
      load('/modules/topics/'),
      load('/modules/lessons/'),
      load('/modules/activities/'),
    ])
    const module = modules.find((candidate: { title: string }) => candidate.title === 'E2E Quiz Workflow')
    const topic = topics.find((candidate: { module: number }) => candidate.module === module?.id)
    const lesson = lessons.find((candidate: { topic: number; title: string }) =>
      candidate.topic === topic?.id && candidate.title === 'Quiz Workflow Lesson')
    const activity = activities.find((candidate: { lesson: number }) => candidate.lesson === lesson?.id)
    return { activity: activity?.id, lesson: lesson?.id, module: module?.id, topic: topic?.id }
  })
  expect(target).toEqual({
    activity: expect.any(Number),
    lesson: expect.any(Number),
    module: expect.any(Number),
    topic: expect.any(Number),
  })
  await page.evaluate(async (activityId) => {
    const headers = { Authorization: `Bearer ${window.__ARALFORGE_E2E_ACCESS_TOKEN__}` }
    const load = async (path: string) => {
      const rows = []
      let next: string | null = `http://127.0.0.1:8001/api${path}`
      while (next) {
        const response = await fetch(next, { headers })
        const payload = await response.json()
        if (Array.isArray(payload)) return payload
        rows.push(...payload.results)
        next = payload.next
      }
      return rows
    }
    const [attempts, gradeItems] = await Promise.all([
      load('/modules/activity-attempts/'),
      load('/grades/items/'),
    ])
    const requests = [
      ...attempts
        .filter((attempt: { activity: number }) => attempt.activity === activityId)
        .map((attempt: { id: number }) => `/modules/activity-attempts/${attempt.id}/`),
      ...gradeItems
        .filter((item: { module_activity: number | null }) => item.module_activity === activityId)
        .map((item: { id: number }) => `/grades/items/${item.id}/`),
    ]
    for (const path of requests) {
      const response = await fetch(`http://127.0.0.1:8001/api${path}`, { headers, method: 'DELETE' })
      if (!response.ok) throw new Error(`Could not reset Quiz workflow fixture: ${path}`)
    }
  }, target.activity)
  const editorRequests: Array<{ method: string; path: string }> = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/')) {
      editorRequests.push({ method: request.method(), path: `${url.pathname}${url.search}` })
    }
  })
  await page.goto(`/admin/modules/${target.module}/topics/${target.topic}/lessons/${target.lesson}/edit`)
  const editor = page.locator('#lesson-editor-main-activity')
  await expect(editor.getByRole('heading', { name: 'Quiz' })).toBeVisible()
  await editor.getByRole('button', { name: 'Preview', exact: true }).click()
  const previewTitle = editor.locator('.activity-preview-surface').getByRole('heading', {
    name: 'Paper Queue Quiz v1 Guide',
  })
  await expect(previewTitle.locator('strong')).toHaveText('Queue')
  await expect(previewTitle.locator('em')).toHaveText('Quiz')
  await expect(previewTitle.locator('code')).toHaveText('v1')
  await expect(previewTitle.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', '/modules')
  await editor.getByRole('button', { name: 'Setup', exact: true }).click()
  expect(editorRequests.filter(request => request.path.includes('/grading-workspace/'))).toHaveLength(0)
  expect(editorRequests.some(request => request.path === `/api/modules/lessons/${target.lesson}/main-activity-workspace/?view=content`)).toBe(true)
  expect(editorRequests.some(request => request.path === `/api/modules/lessons/${target.lesson}/main-activity-workspace/?view=links`)).toBe(true)
  const forbiddenInitialCollections = [
    '/api/modules/activities/',
    '/api/modules/activity-questions/',
    '/api/modules/activity-choices/',
    '/api/modules/activity-matching-pairs/',
    '/api/accounts/users/',
    '/api/subjects/subject-schedules/',
    '/api/subjects/schedule-students/',
    '/api/grades/categories/',
    '/api/grades/items/',
  ]
  for (const path of forbiddenInitialCollections) {
    expect(editorRequests.some(request =>
      request.method === 'GET' &&
      (request.path === path || request.path.startsWith(`${path}?`)),
    )).toBe(false)
  }
  await expect(editor.getByLabel('Points (from published questions)')).toBeDisabled()
  await expect(editor.getByLabel('Grading period')).toHaveValue('PRELIM')
  await expect(editor.getByLabel('Opens at')).toHaveCount(0)
  await expect(editor.getByLabel('Due at')).toHaveCount(0)
  const atomicSave = page.waitForResponse(
    (response) => response.url().includes('/api/modules/activities/atomic-save/') && response.request().method() === 'PUT',
  )
  await editor.getByLabel('Passing score').fill('8')
  await expect(editor.getByText('Unpublished changes', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: 'Publish changes' }).click()
  await atomicSave
  await expect(editor.getByText('Saved', { exact: true }).first()).toBeVisible()
  const workspaceGetsAfterSave = editorRequests.filter(
    request => request.method === 'GET' && request.path.includes(`/api/modules/lessons/${target.lesson}/main-activity-workspace/`),
  )
  expect(workspaceGetsAfterSave).toHaveLength(2)
  const gradingWorkspace = page.waitForResponse(
    response => response.url().includes('/grading-workspace/') && response.request().method() === 'GET',
  )
  await editor.getByRole('button', { name: /^Grading/ }).click()
  await gradingWorkspace
  await expect(editor.getByRole('heading', { name: 'Count this Quiz in the gradebook' })).toBeVisible()
  await expect(editor.getByRole('heading', { name: 'Student extensions' })).toHaveCount(0)
  expect(editorRequests.filter(request => request.path.includes('/grading-workspace/'))).toHaveLength(1)

  const classRows = editor.locator('.activity-grading-row')
  await expect(classRows).toHaveCount(5)
  await editor.getByRole('button', { name: 'Select all' }).click()
  await expect(classRows.nth(0).getByRole('checkbox')).toBeChecked()
  await expect(classRows.nth(1).getByRole('checkbox')).toBeChecked()
  await expect(classRows.nth(2).getByRole('checkbox')).toBeChecked()
  await expect(classRows.nth(3).getByRole('checkbox')).toBeChecked()
  await expect(classRows.nth(4).getByRole('checkbox')).toBeChecked()
  await editor.getByRole('button', { name: 'Apply selected assignments' }).click()
  await expect(editor.getByRole('status')).toContainText('Assignments applied: 5 linked')

  const gradebookLinks = editor.getByRole('link', { name: 'Open Gradebook' })
  await expect(gradebookLinks).toHaveCount(5)
  await testInfo.attach('bulk-main-activity-links', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  })
  await gradebookLinks.first().click()
  await expect(page).toHaveURL(/\/admin\/gradebook\?schedule=\d+&period=PRELIM&category=\d+&item=\d+&filter=PENDING/)
  await expect(page.getByRole('heading', { name: 'Gradebook' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Pending/ }).first()).toContainText('3')

  await page.getByRole('button', { name: 'Enter paper scores' }).click()
  await page.getByLabel('Paper score for Alex Rivera').fill('9.5')
  await page.getByRole('button', { name: 'Save paper scores' }).click()
  await expect(page.getByRole('status')).toContainText('1 new, 0 corrected')
  await expect(page.getByRole('button', { name: /Pending/ }).first()).toContainText('2')
  await testInfo.attach('inline-paper-score-entry', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  })
  await page.getByRole('button', { name: 'Close paper score entry' }).click()

  const paperButtons = page.getByRole('button', { exact: true, name: 'Enter paper score' })
  await expect(paperButtons).toHaveCount(2)
  await paperButtons.first().click()

  let dialog = page.getByRole('dialog', { name: 'Enter paper score' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Maximum score')
  await dialog.getByRole('spinbutton', { name: 'Paper score' }).fill('10')
  await expect(dialog).toContainText('100%')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog', { name: 'Discard unsaved paper score?' })).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  await dialog.getByRole('button', { name: 'Save paper score' }).click()

  dialog = page.getByRole('dialog', { name: 'Enter paper score' })
  await expect(dialog).toContainText('Next pending student')
  await expect(dialog).toContainText('10.00 / 10.00')
  await testInfo.attach('next-pending-paper-score', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  })
  await dialog.getByRole('spinbutton', { name: 'Paper score' }).fill('8')
  await page.keyboard.press('Control+s')

  await expect(dialog).toBeHidden()
  await expect(page.getByRole('status')).toContainText('Paper entry complete: no pending students remain')
  await expect(page).toHaveURL(/filter=PENDING/)

  await page.getByLabel('Submission summary').getByRole('button', { name: /Paper/ }).click()
  const editButtons = page.getByRole('button', { name: 'Edit paper score' })
  await expect(editButtons).toHaveCount(3)
  await page.locator('.gradebook-score-table tbody tr').filter({ hasText: 'Alex Rivera' }).getByRole('button', { name: 'Edit paper score' }).click()
  dialog = page.getByRole('dialog', { name: 'Correct paper score' })
  await expect(dialog.getByRole('spinbutton', { name: 'Paper score' })).toHaveValue('9.50')
  await dialog.getByRole('spinbutton', { name: 'Paper score' }).fill('9')
  await dialog.getByRole('button', { name: 'Update paper score' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('status')).toContainText('Paper score corrected')

  const scheduleId = Number(new URL(page.url()).searchParams.get('schedule'))
  const adminToken = await page.evaluate(() => window.__ARALFORGE_E2E_ACCESS_TOKEN__ as string)
  const temporaryAccess = await page.evaluate(async (moduleId) => {
    const headers = {
      Authorization: `Bearer ${window.__ARALFORGE_E2E_ACCESS_TOKEN__}`,
      'Content-Type': 'application/json',
    }
    const usersResponse = await fetch('http://127.0.0.1:8001/api/accounts/users/?limit=100', { headers })
    const usersPayload = await usersResponse.json()
    const student = usersPayload.results.find(
      (candidate: { username: string }) => candidate.username === 'E2E-001',
    )
    const grantsResponse = await fetch('http://127.0.0.1:8001/api/modules/access/?limit=100', { headers })
    const grantsPayload = await grantsResponse.json()
    const existing = grantsPayload.results.find(
      (candidate: { module: number; student: number }) =>
        candidate.module === moduleId && candidate.student === student.id,
    )
    if (existing?.is_active) {
      return { cleanup: 'deactivate', id: existing.id }
    }
    if (existing) {
      await fetch(`http://127.0.0.1:8001/api/modules/access/${existing.id}/`, {
        body: JSON.stringify({ is_active: true }),
        headers,
        method: 'PATCH',
      })
      return { cleanup: 'deactivate', id: existing.id }
    }
    const accessResponse = await fetch('http://127.0.0.1:8001/api/modules/access/', {
      body: JSON.stringify({ module: moduleId, student: student.id, is_active: true }),
      headers,
      method: 'POST',
    })
    const access = await accessResponse.json()
    return { cleanup: 'delete', id: access.id }
  }, target.module)
  try {
    const signedOut = page.waitForResponse(response => response.url().endsWith('/api/auth/logout/'))
    await page.locator('button[title="Sign out"]:visible').click()
    await page.locator('.logout-confirmation').getByRole('button', { name: 'Sign out', exact: true }).click()
    expect((await signedOut).status()).toBe(204)
    await expect(page.getByRole('heading', { name: 'Sign in to AralForge' })).toBeVisible()
    await page.getByLabel('Student number').fill('E2E-001')
    await page.getByLabel('Password', { exact: true }).fill('e2e-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.waitForURL((url) => url.pathname === '/')
    await page.goto(
      `/modules/${target.module}?topic=${target.topic}&lesson=${target.lesson}&schedule=${scheduleId}`,
    )
    const quizTitle = page.getByRole('heading', { name: 'Paper Queue Quiz v1 Guide' })
    await expect(quizTitle.locator('strong')).toHaveText('Queue')
    await expect(quizTitle.locator('em')).toHaveText('Quiz')
    await expect(quizTitle.locator('code')).toHaveText('v1')
    await expect(quizTitle.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', '/modules')
    const quizCard = page.locator('.activity-card').filter({ hasText: 'Paper Queue Quiz v1 Guide' })
    const quizCardTitle = quizCard.locator('.activity-card__title')
    await expect(quizCardTitle.locator('strong')).toHaveText('Queue')
    await expect(quizCard.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', '/modules')
    await expect(
      page.locator('.activity-card').filter({ hasText: 'Database Reflection' }).locator('.activity-card__title'),
    ).toHaveText('Database Reflection')
    await expect(page.getByText('Paper submission final', { exact: true })).toBeVisible()
    await expect(page.getByText(
      'The checked-paper score is final for this activity. Individual paper answers were not stored online.',
    )).toBeVisible()
    await expect(page.getByRole('region', { name: 'Paper attempt review' })).toContainText(
      'Individual paper answers are not available online.',
    )
  } finally {
    await page.evaluate(async ({ cleanup, id, token }) => {
      if (cleanup === 'none') return
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      }
      await fetch(`http://127.0.0.1:8001/api/modules/access/${id}/`, cleanup === 'delete'
        ? { headers, method: 'DELETE' }
        : { body: JSON.stringify({ is_active: false }), headers, method: 'PATCH' })
    }, { ...temporaryAccess, token: adminToken })
  }
})

test('published editor conflict preserves recovery actions', async ({ page }, testInfo) => {
  await signIn(page)
  const target = await findWorkflowLesson(page)
  expect(target).toEqual({
    lesson: expect.any(Number),
    module: expect.any(Number),
    topic: expect.any(Number),
  })
  await page.goto(`/admin/modules/${target.module}/topics/${target.topic}/lessons/${target.lesson}/edit`)
  const editor = page.locator('#lesson-editor-main-activity')
  await expect(editor.getByRole('heading', { name: 'Quiz' })).toBeVisible()

  await page.route('**/api/modules/activities/atomic-save/', async route => {
    if (route.request().method() === 'PUT') {
      await route.fulfill({
        body: JSON.stringify({
          detail: 'This Quiz was changed in another editor.',
          current_revision: 999,
        }),
        contentType: 'application/json',
        status: 409,
      })
      return
    }
    await route.continue()
  })
  await editor.getByLabel('Passing score').fill('7.5')
  await expect(editor.getByText('Unpublished changes', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: 'Publish changes' }).click()

  await expect(
    editor.getByRole('alert').filter({ hasText: 'A newer server revision is available' }),
  ).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Download local draft' })).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Reload server version' })).toBeVisible()
  const download = page.waitForEvent('download')
  await editor.getByRole('button', { name: 'Download local draft' }).click()
  await download
  await testInfo.attach('published-main-activity-conflict', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  })
})
