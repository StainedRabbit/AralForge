import { expect, test, type Page } from '@playwright/test'

async function openTeacherGrades(page: Page) {
  await page.goto('/admin/grades')
  await page.getByLabel('Student number').fill('e2e-teacher')
  await page.getByLabel('Password', { exact: true }).fill('e2e-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL(/\/admin(?:\/)?$/)
  await page.goto('/admin/grades')
  await expect(page.getByRole('heading', { name: 'Grades', exact: true })).toBeVisible()
}

test('teacher Grades opens as a class-first grading hub', async ({ page }) => {
  await openTeacherGrades(page)

  const workspace = page.getByRole('navigation', { name: 'Grade workspace' })
  await expect(workspace.getByRole('button', { name: 'Class overview' })).toHaveAttribute('aria-current', 'page')
  await expect(workspace.getByRole('button')).toHaveCount(2)
  await expect(workspace.getByRole('button', { name: 'Computed records' })).toHaveCount(0)
  await expect(workspace.getByRole('button', { name: 'Rewards' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Classes', exact: true })).toBeVisible()
  await expect(page.locator('.grade-class-card')).not.toHaveCount(0)
  const openClass = page.locator('.grade-class-card').filter({ hasText: 'E2E101' }).getByRole('link', { name: 'Open class' })
  const classHref = await openClass.getAttribute('href')
  expect(classHref).toMatch(/^\/admin\/classes\?schedule=\d+$/)
  const scheduleId = new URL(classHref!, 'http://localhost').searchParams.get('schedule')

  await openClass.click()
  await expect(page).toHaveURL(new RegExp(`/admin/classes\\?schedule=${scheduleId}$`))
  await expect(page.getByRole('heading', { name: 'Roster' })).toBeVisible()
  await expect(page.locator('.class-list__item.active')).toContainText('E2E101')

  await page.goto('/admin/grades')

  await workspace.getByRole('button', { name: 'Grading setup' }).click()
  await expect(page).toHaveURL(/view=setup/)
  await expect(page.getByRole('heading', { name: 'Grading Templates' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Back to classes' })).toBeVisible()

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(workspace).toBeVisible()
  await expect(workspace.getByRole('button')).toHaveCount(2)
})

test('Grades requests only the active dataset', async ({ page }) => {
  await openTeacherGrades(page)
  const requestedPaths: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/')) requestedPaths.push(url.pathname)
  })

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Classes', exact: true })).toBeVisible()
  expect(requestedPaths).toContain('/api/grades/teacher-overview/')
  expect(requestedPaths).not.toContain('/api/grades/templates/')
  expect(requestedPaths).not.toContain('/api/grades/student-categories/')
  expect(requestedPaths).not.toContain('/api/gamification/points/')

  requestedPaths.length = 0
  await page.getByRole('navigation', { name: 'Grade workspace' }).getByRole('button', { name: 'Grading setup' }).click()
  await expect(page.getByRole('heading', { name: 'Grading Templates' })).toBeVisible()
  expect(requestedPaths).toContain('/api/grades/templates/')
  expect(requestedPaths).not.toContain('/api/grades/categories/')
  expect(requestedPaths).not.toContain('/api/grades/student-categories/')
  expect(requestedPaths).not.toContain('/api/gamification/points/')
})

test('stale Records and Rewards URLs return to the class overview without loading removed data', async ({ page }) => {
  await openTeacherGrades(page)
  const requestedPaths: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/')) requestedPaths.push(url.pathname)
  })

  for (const removedView of ['records', 'rewards']) {
    requestedPaths.length = 0
    await page.goto(`/admin/grades?view=${removedView}&dataset=final_grades&schedule=1&period=FINAL&status=PENDING&student=2`)
    await expect(page.getByRole('navigation', { name: 'Grade workspace' }).getByRole('button', { name: 'Class overview' })).toHaveAttribute('aria-current', 'page')
    await expect(page).toHaveURL(/\/admin\/grades$/)
    expect(requestedPaths).not.toContain('/api/grades/student-categories/')
    expect(requestedPaths).not.toContain('/api/grades/period-grades/')
    expect(requestedPaths).not.toContain('/api/grades/final-grades/')
    expect(requestedPaths).not.toContain('/api/gamification/points/')
    expect(requestedPaths).not.toContain('/api/gamification/student-badges/')
  }
})

test('gradebook saves edits hidden by roster search and protects dirty navigation', async ({ page }) => {
  await openTeacherGrades(page)
  const card = page.locator('.grade-class-card').filter({ hasText: 'E2E101' })
  await card.getByRole('link', { name: 'Open Gradebook' }).click()
  await expect(page.getByRole('heading', { name: 'Gradebook', exact: true })).toBeVisible()

  const name = `Gradebook draft regression ${Date.now()}`
  await page.locator('.gradebook-item-form').getByLabel('Title').fill(name)
  await page.getByRole('button', { name: 'Create item' }).click()
  await expect(page.locator('.gradebook-item.active')).toContainText(name)
  const mark = page.getByRole('spinbutton', { name: 'Score for Alex Rivera' })
  await mark.fill('0')
  const search = page.getByPlaceholder('Search student or student number')
  await search.fill('Jamie')
  await expect(mark).toHaveCount(0)
  await expect(page.getByRole('spinbutton', { name: 'Score for Jamie Santos' })).toBeVisible()
  await expect(page.getByText('1 outside the current view.', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Save 1 score change' }).click()
  await expect(page.getByText('1 score change saved.', { exact: true })).toBeVisible()
  await search.clear()
  await expect(mark).toHaveValue('0.00')

  await mark.fill('3.25')
  await page.getByRole('combobox', { name: 'Period', exact: true }).selectOption('MIDTERM')
  const confirmation = page.getByRole('alertdialog', { name: 'Unsaved grades' })
  await expect(confirmation).toBeVisible()
  await confirmation.getByRole('button', { name: 'Stay', exact: true }).click()
  await expect(mark).toHaveValue('3.25')

  await page.getByRole('button', { name: 'Category grid', exact: true }).click()
  const alex = page.getByRole('spinbutton', { name: `${name} score for Alex Rivera` })
  await expect(alex).toHaveValue('3.25')
  await alex.evaluate((cell) => {
    const clipboard = new DataTransfer()
    clipboard.setData('text/plain', '7.5\n8.25')
    cell.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
  })
  await expect(page.getByText('2 valid scores', { exact: false })).toBeVisible()
  await expect(alex).toHaveValue('3.25')
  await page.getByRole('button', { name: 'Apply to pending edits' }).click()
  await expect(alex).toHaveValue('7.5')
  await alex.press('Enter')
  await expect(page.getByRole('spinbutton', { name: `${name} score for Jamie Santos` })).toBeFocused()
})

test('a publishing pilot releases, corrects, and withdraws a student grade', async ({ page, browser, request }) => {
  const login = await request.post('/api/auth/token/', { data: { username: 'e2e-teacher', password: 'e2e-password' } })
  expect(login.ok()).toBeTruthy()
  const headers = { Authorization: `Bearer ${(await login.json()).access}` }
  const schedules = await request.get('/api/subjects/subject-schedules/?search=E2E101&limit=1', { headers })
  const seed = (await schedules.json()).results[0]
  const capability = await request.get(`/api/grades/gradebook/${seed.id}/release/`, { headers })
  test.skip(!(await capability.json()).publishing_enabled, 'Enable the publishing pilot on the test server.')

  async function create(path: string, data: Record<string, string | number>) {
    const result = await request.post(`/api/${path}`, { headers, data })
    expect(result.status(), `${path} returned ${result.status()}`).toBe(201)
    return result.json() as Promise<{ id: number }>
  }

  const roster = await request.get(`/api/subjects/subject-schedules/${seed.id}/roster/?search=E2E-001`, { headers })
  const student = (await roster.json()).results[0].student
  const code = `PUB${Date.now().toString(36).toUpperCase()}`
  const subject = await create('subjects/subjects/', { code, name: 'Publishing pilot fixture' })
  const schedule = await create('subjects/subject-schedules/', {
    subject: subject.id, school_year_semester: seed.school_year_semester,
    days: 'MO', start_time: '16:00', end_time: '17:00', section: 'Pilot',
  })
  await create('subjects/schedule-students/', { schedule: schedule.id, student })
  const category = await create('grades/categories/', {
    subject: subject.id, category: 'QUIZ', grading_period: 'PRELIM', weight: 100, name: 'Pilot quiz',
  })
  const item = await create('grades/items/', { schedule: schedule.id, grade_category: category.id, title: 'Pilot score', points_possible: 10 })
  const score = await create('grades/item-scores/', { grade_item: item.id, student, raw_score: '7.00' })

  await openTeacherGrades(page)
  await page.goto(`/admin/gradebook?schedule=${schedule.id}`)
  await page.getByText('Grade publication and release history', { exact: true }).click()
  await page.getByRole('button', { name: 'Set up publishing pilot' }).click()
  await page.getByRole('button', { name: 'Start publishing pilot' }).click()

  const studentContext = await browser.newContext()
  try {
    const studentPage = await studentContext.newPage()
    await studentPage.goto('/grades')
    await studentPage.getByLabel('Student number').fill('E2E-001')
    await studentPage.getByLabel('Password', { exact: true }).fill('e2e-password')
    await studentPage.getByRole('button', { name: 'Sign in' }).click()
    await studentPage.waitForURL(/\/$/)
    await studentPage.goto('/grades')
    const classGrades = studentPage.locator('.student-class-grades').filter({ hasText: code })
    await expect(classGrades).toContainText('Awaiting publication')

    await page.getByRole('button', { name: 'Check release readiness' }).click()
    await expect(page.getByText('1 students ready', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Publish Prelim grades' }).click()
    await expect(page.getByText('Grades published.', { exact: true })).toBeVisible()
    await studentPage.reload()
    await expect(classGrades).toContainText('7.00 / 10.00')

    const update = await request.patch(`/api/grades/item-scores/${score.id}/`, { headers, data: { raw_score: '8.00' } })
    expect(update.ok()).toBeTruthy()
    await page.getByRole('button', { name: 'Check release readiness' }).click()
    await page.getByLabel('Revision note for students').fill('Corrected the verified mark.')
    await page.getByRole('button', { name: 'Publish Prelim grades' }).click()
    await expect(page.getByText('Prelim · Revision 2', { exact: true })).toBeVisible()
    await studentPage.reload()
    await expect(classGrades).toContainText('8.00 / 10.00')

    await page.getByRole('button', { name: 'Withdraw', exact: true }).click()
    await page.getByLabel('Withdrawal reason').fill('Further review requested.')
    await page.getByRole('button', { name: 'Confirm withdrawal' }).click()
    await expect(page.getByText('Release withdrawn.', { exact: true })).toBeVisible()
    await studentPage.reload()
    await expect(classGrades).toContainText('Awaiting publication')
  } finally {
    await studentContext.close()
  }
})
