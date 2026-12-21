import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'

async function openStudents(page: Page, username = 'e2e-teacher') {
  await page.goto('/admin/students')
  await page.getByLabel('Student number').fill(username)
  await page.getByLabel('Password', { exact: true }).fill('e2e-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL(/\/admin(?:\/)?$/)
  await page.goto('/admin/students')
  await expect(page.getByRole('heading', { name: 'Students' })).toBeVisible()
}

test('admin can stop and resume quiz submissions for every student', async ({ page, request }) => {
  await openStudents(page, 'e2e-admin')
  const token = await page.evaluate(() => window.__ARALFORGE_E2E_ACCESS_TOKEN__)
  try {
    await page.goto('/admin')
    const controls = page.locator('.section-block').filter({
      has: page.getByRole('heading', { name: 'All student quiz submissions' }),
    })
    const openStatus = controls.getByText('Submissions are open for all students.', { exact: true })
    await expect(openStatus).toBeVisible()

    page.once('dialog', (dialog) => dialog.accept())
    await controls.getByRole('button', { name: 'Stop for all students' }).click()
    await expect(controls.getByText('Submissions are stopped for all students.', { exact: true })).toBeVisible()
    await expect(controls.getByText('Online quiz submissions are stopped for all students.', { exact: true })).toBeVisible()

    page.once('dialog', (dialog) => dialog.accept())
    await controls.getByRole('button', { name: 'Resume for all students' }).click()
    await expect(openStatus).toBeVisible()
    await expect(controls.getByText('Online quiz submissions have resumed for all students.', { exact: true })).toBeVisible()
  } finally {
    const cleanup = await request.patch('/api/modules/quiz-submission-access/global/', {
      data: { submissions_closed: false },
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(cleanup.ok()).toBeTruthy()
  }
})

test('student list keeps its row action without the Advanced tools view', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  await page.setViewportSize({ width: 1440, height: 900 })
  await openStudents(page)
  await expect(page.locator('.students-page .page-header')).not.toContainText('People and access')
  await expect(page.locator('.students-page .page-header')).not.toContainText('Find students by name')
  expect((await page.locator('.students-page .page-header').boundingBox())!.height).toBeLessThanOrEqual(80)
  await expect(page.getByRole('region', { name: 'Student list' })).toBeVisible()
  await expect(page.locator('.students-table tbody tr').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add student', exact: true })).toBeVisible()
  await expect(page.getByRole('tab')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'View E2E-001', exact: true })).toBeVisible()
  await expect(page.getByText('Advanced tools', { exact: true })).toHaveCount(0)
  expect(requests.some((url) => /\/api\/accounts\/users\/\?/.test(url))).toBe(false)
  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const dialog = page.locator('.students-page')
  await expect(dialog).toContainText('E2E-001')
  await expect(dialog.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute('aria-selected', 'true')
  await dialog.getByRole('tab', { name: 'Details', exact: true }).click()
  await expect(dialog.getByRole('form', { name: 'Account details' })).toBeVisible()
  await expect(dialog.getByRole('form', { name: 'Student profile' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Reset password' })).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: 'Enrollments', exact: true })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: 'Modules', exact: true })).toBeVisible()
  await dialog.getByRole('tab', { name: 'Enrollments', exact: true }).click()
  await expect(dialog.getByRole('form', { name: 'Enrollment details' })).toBeVisible()
  await dialog.getByRole('tab', { name: 'Modules', exact: true }).click()
  await expect(dialog.locator('.student-module-grant-form')).toBeVisible()
  await dialog.getByRole('link', { name: 'Back to students' }).click()
  await expect(page.getByRole('link', { name: 'View E2E-001', exact: true })).toBeVisible()
})

test('teacher can stop and resume one student’s quiz submissions', async ({ page, request }) => {
  await openStudents(page)
  await page.getByRole('link', { name: 'View E2E-002', exact: true }).click()
  const attemptsTab = page.getByRole('tab', { name: 'Attempts', exact: true })
  const accessResponse = page.waitForResponse((response) =>
    /\/quiz-submission-access\/students\/\d+\/$/.test(response.url()) && response.request().method() === 'GET',
  )
  await attemptsTab.click()
  const loaded = await accessResponse
  expect(loaded.ok()).toBeTruthy()
  const accessUrl = loaded.url()
  const token = await page.evaluate(() => window.__ARALFORGE_E2E_ACCESS_TOKEN__)
  const controls = page.getByRole('region', { name: 'Quiz submissions', exact: true })
  const stop = controls.getByRole('button', { name: 'Stop quiz submissions' })
  const resume = controls.getByRole('button', { name: 'Resume quiz submissions' })
  await expect(controls.getByRole('status')).toHaveText('Quiz submissions are allowed.')
  await expect(page.getByRole('button', { name: 'Reset attempts', exact: true })).toHaveCount(0)

  page.once('dialog', (confirmation) => confirmation.dismiss())
  await stop.click()
  await expect(stop).toBeEnabled()

  try {
    page.once('dialog', (confirmation) => confirmation.accept())
    await stop.click()
    await expect(controls.getByRole('status')).toHaveText('Quiz submissions are stopped.')

    await page.reload()
    await attemptsTab.click()
    await expect(resume).toBeEnabled()
    page.once('dialog', (confirmation) => confirmation.accept())
    await resume.click()
    await expect(controls.getByRole('status')).toHaveText('Quiz submissions are allowed.')
  } finally {
    const cleanup = await request.patch(accessUrl, {
      data: { submissions_closed: false },
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(cleanup.ok()).toBeTruthy()
  }
})

test('student workspace filters and saves scores, and resolves individual conflicts', async ({ page, request }) => {
  await openStudents(page)
  await page.goto('/admin/gradebook')
  const title = `Student workspace score ${Date.now()}`
  await page.locator('.gradebook-item-form').getByLabel('Title').fill(title)
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/grades/items/'))
  await page.getByRole('button', { name: 'Create item' }).click()
  const item = await (await created).json() as { id: number; grade_category: number }
  await expect(page.locator('.gradebook-item.active')).toContainText(title)
  const secondTitle = `${title} second`
  await page.locator('.gradebook-item-form').getByLabel('Title').fill(secondTitle)
  await page.getByRole('button', { name: 'Create item' }).click()
  await expect(page.locator('.gradebook-item.active')).toContainText(secondTitle)
  await page.goto('/admin/students')
  const notice = page.getByRole('button', { name: 'Got it' })
  if (await notice.isVisible()) await notice.click()
  await page.getByRole('link', { name: 'Grades for E2E-001', exact: true }).click()
  const score = page.getByRole('spinbutton', { name: `Score for ${title}`, exact: true })
  const second = page.getByRole('spinbutton', { name: `Score for ${secondTitle}`, exact: true })
  const gradeSummary = page.getByRole('region', { name: 'Grade summary' })
  await expect(gradeSummary.locator('dt')).toHaveText(['Prelim', 'Midterm', 'Prefinal', 'Final period'])
  const filters = page.getByRole('group', { name: 'Score filters' })
  await expect(score).toBeVisible()
  await filters.getByRole('combobox', { name: 'Grading period', exact: true }).selectOption('PRELIM')
  await filters.getByRole('combobox', { name: 'Category', exact: true }).selectOption(String(item.grade_category))
  await filters.getByLabel('Needs a score').check()
  await score.fill('999999')
  await page.getByRole('button', { name: 'Save scores' }).click()
  await expect(score).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByText('Enter a number from 0 to', { exact: false })).toBeVisible()
  await score.fill('7')
  page.once('dialog', (dialog) => dialog.dismiss())
  await page.getByRole('tab', { name: 'Details', exact: true }).click()
  await expect(score).toHaveValue('7')
  await filters.getByLabel('Find a score item').fill(secondTitle)
  await expect(score).toHaveCount(0)
  await expect(page.getByText('1 edit outside current filters')).toBeVisible()
  await second.fill('5')
  await page.setViewportSize({ width: 390, height: 844 })
  if (await notice.isVisible()) await notice.click()
  await expect.poll(() => page.getByRole('region', { name: 'Score changes' }).evaluate((element) => {
    const bar = element.getBoundingClientRect()
    const navigation = document.querySelector('.mobile-tabbar')!.getBoundingClientRect()
    return bar.top >= 0 && bar.bottom <= navigation.top
  })).toBe(true)
  await page.getByRole('button', { name: 'Save scores' }).click()
  await expect(page.getByText('Scores saved.')).toBeVisible()
  await expect(second).toHaveCount(0)
  await expect(page.getByText('No score items match these filters.')).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.reload()
  await expect(score).toHaveValue('7.00')
  await expect(second).toHaveValue('5.00')
  await score.fill('8')
  await second.fill('6')

  const login = await request.post('/api/auth/token/', { data: { username: 'e2e-teacher', password: 'e2e-password' } })
  expect(login.ok()).toBeTruthy()
  const headers = { Authorization: `Bearer ${(await login.json()).access}` }
  const student = new URL(await page.getByRole('link', { name: `Open score workflow for ${title}`, exact: true }).getAttribute('href') ?? '', page.url()).searchParams.get('student')
  const otherEdit = await request.post('/api/grades/item-scores/batch/', {
    headers, data: { changes: [{ grade_item: item.id, student: Number(student), operation: 'upsert', raw_score: '9.00' }] },
  })
  expect(otherEdit.ok()).toBeTruthy()
  await page.getByRole('button', { name: 'Save scores' }).click()
  const conflicts = page.getByRole('region', { name: 'Review conflicting scores' })
  await expect(conflicts).toContainText('9.00')
  await expect(conflicts).toContainText('Your edit')
  await expect(score).toHaveValue('8')
  await expect(page.getByRole('button', { name: 'Save scores' })).toBeDisabled()
  await conflicts.getByRole('button', { name: `Keep my edit for ${title}`, exact: true }).click()
  await expect(second).toHaveValue('6')
  await page.getByRole('button', { name: 'Save scores' }).click()
  await expect(score).toHaveValue('8.00')
  await expect(second).toHaveValue('6.00')
})

test('Grades shortcut returns to the same student directory results and focus', async ({ page }) => {
  await openStudents(page)
  await page.getByRole('searchbox', { name: 'Search students' }).fill('E2E-00')
  await page.getByLabel('Profile status').selectOption('active')
  const grades = page.getByRole('link', { name: 'Grades for E2E-002', exact: true })
  await expect(grades).toBeVisible()
  await grades.click()
  await expect(page.getByRole('tab', { name: 'Grades', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('link', { name: 'Back to students' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search students' })).toHaveValue('E2E-00')
  await expect(page.getByLabel('Profile status')).toHaveValue('active')
  await expect(grades).toBeFocused()
})

test('student workspace supports mobile tabs and dark theme', async ({ page }, testInfo) => {
  await openStudents(page)
  const notice = page.getByRole('button', { name: 'Got it' })
  if (await notice.isVisible()) await notice.click()
  await page.setViewportSize({ width: 320, height: 720 })
  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const tabs = page.getByRole('tablist', { name: 'Student detail sections' })
  const overview = tabs.getByRole('tab', { name: 'Overview' })
  await overview.focus()
  await overview.press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Grades' })).toBeFocused()
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', await tabs.getByRole('tab', { name: 'Grades' }).getAttribute('id') ?? '')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.evaluate(() => document.documentElement.setAttribute('data-effective-theme', 'dark'))
  await expect(page.locator('.students-class')).toHaveCSS('background-color', 'rgb(24, 36, 55)')
  await page.screenshot({ path: testInfo.outputPath('student-mobile.png'), fullPage: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: testInfo.outputPath('student-desktop.png'), fullPage: true })
})

test('admin can confirm a password reset in Student details', async ({ page, browser }) => {
  await openStudents(page, 'e2e-admin')
  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const dialog = page.locator('.students-page')
  await dialog.getByRole('tab', { name: 'Details', exact: true }).click()
  await dialog.getByRole('button', { name: 'Reset password' }).click()
  await expect(dialog).toContainText('current sessions will end')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog.getByRole('button', { name: 'Confirm reset' })).toHaveCount(0)

  let fail = true
  await page.route('**/api/accounts/students/*/reset-password/', async (route) => {
    if (fail) {
      fail = false
      await route.fulfill({ status: 500, json: { detail: 'Reset failed. Try again.' } })
    } else await route.continue()
  })
  await dialog.getByRole('button', { name: 'Reset password' }).click()
  await dialog.getByRole('button', { name: 'Confirm reset' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Reset failed. Try again.')
  await dialog.getByRole('button', { name: 'Confirm reset' }).click()
  await expect(dialog.getByRole('status')).toContainText('E2E-001')
  await expect(dialog.getByRole('status')).toContainText('must create a new password')
  await expect(dialog.getByRole('form', { name: 'Student profile' })).toContainText('temporary password')
  await dialog.getByRole('link', { name: 'Back to students' }).click()

  const studentPage = await browser.newPage()
  await studentPage.goto('/admin/students')
  await studentPage.getByLabel('Student number').fill('E2E-001')
  await studentPage.getByLabel('Password', { exact: true }).fill('E2E-001')
  await studentPage.getByRole('button', { name: 'Sign in' }).click()
  await expect(studentPage.getByText('Create your password')).toBeVisible()
  await studentPage.getByLabel('New password', { exact: true }).fill('e2e-password')
  await studentPage.getByLabel('Confirm new password', { exact: true }).fill('e2e-password')
  await studentPage.getByRole('button', { name: 'Set password and continue' }).click()
  await expect(studentPage.locator('.sidebar')).toBeVisible()
  await studentPage.close()
})

test('admin can restore one student’s active-semester quiz attempts with a downloaded backup', async ({ page }) => {
  await openStudents(page, 'e2e-admin')
  const backupId = randomUUID()
  await page.evaluate(({ backupId }) => {
    localStorage.setItem('aralforge-backup-job', backupId)
    localStorage.setItem('aralforge-backup-downloaded-job', backupId)
  }, { backupId })
  await page.route(`**/api/jobs/${backupId}/`, async (route) => {
    await route.fulfill({ json: {
      id: backupId,
      job_type: 'BACKUP',
      status: 'SUCCEEDED',
      finished_at: new Date().toISOString(),
    } })
  })

  await page.route('**/api/modules/attempt-resets/students/*/', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: {
        semester: { id: 9, name: 'First Semester 2026-2027' },
        attempt_limit: 3,
        eligible_context_count: 2,
        paper_excluded_context_count: 1,
        already_reset_context_count: 1,
        history_preserved: true,
      } })
      return
    }
    const body = route.request().postDataJSON()
    expect(body).toEqual({ confirm: true, backup_job_id: backupId })
    await route.fulfill({ json: {
      semester: { id: 9, name: 'First Semester 2026-2027' },
      attempt_limit: 3,
      eligible_context_count: 2,
      paper_excluded_context_count: 1,
      already_reset_context_count: 2,
      history_preserved: true,
      reset_context_count: 2,
    } })
  })

  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const dialog = page.locator('.students-page')
  await dialog.getByRole('tab', { name: 'Attempts', exact: true }).click()
  await expect(dialog.getByText('2 eligible quiz contexts')).toBeVisible()
  await expect(dialog.getByText('1 previously reset; another reset is allowed')).toBeVisible()
  await expect(dialog.getByText('1 paper-final contexts excluded')).toBeVisible()
  await expect(dialog.getByText('A recent downloaded full backup is ready.')).toBeVisible()
  page.on('dialog', (confirmation) => confirmation.accept())

  await dialog.getByRole('button', { name: 'Reset attempts', exact: true }).click()
  await expect(dialog.locator('.student-attempt-reset__success')).toContainText('Granted fresh attempts in 2 quiz contexts.')
  await expect(dialog.locator('.student-attempt-reset__success')).toContainText('Existing history and scores were preserved.')
})

test('an unavailable backup disables the per-student reset after the server rejects it', async ({ page }) => {
  await openStudents(page, 'e2e-admin')
  const backupId = randomUUID()
  await page.evaluate(({ backupId }) => {
    localStorage.setItem('aralforge-backup-job', backupId)
    localStorage.setItem('aralforge-backup-downloaded-job', backupId)
  }, { backupId })
  await page.route(`**/api/jobs/${backupId}/`, async (route) => {
    await route.fulfill({ json: {
      id: backupId,
      job_type: 'BACKUP',
      status: 'SUCCEEDED',
      finished_at: new Date().toISOString(),
    } })
  })
  await page.route('**/api/modules/attempt-resets/students/*/', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: {
        semester: { id: 9, name: 'First Semester 2026-2027' },
        attempt_limit: 3,
        eligible_context_count: 1,
        paper_excluded_context_count: 0,
        already_reset_context_count: 0,
        history_preserved: true,
      } })
      return
    }
    await route.fulfill({ status: 409, json: { detail: 'Download a fresh completed full backup before applying the reset.' } })
  })

  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const dialog = page.locator('.students-page')
  await dialog.getByRole('tab', { name: 'Attempts', exact: true }).click()
  await expect(dialog.getByText('A recent downloaded full backup is ready.')).toBeVisible()
  page.on('dialog', (confirmation) => confirmation.accept())
  await dialog.getByRole('button', { name: 'Reset attempts', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('Download a fresh completed full backup')
  await expect(dialog.getByRole('button', { name: 'Reset attempts', exact: true })).toBeDisabled()
  await expect(dialog.getByText('Create and download a fresh full backup from the admin overview before resetting attempts.')).toBeVisible()
})

test('student attempt reset stays disabled until a recent backup is downloaded', async ({ page }) => {
  await openStudents(page, 'e2e-admin')
  await page.evaluate(() => {
    localStorage.removeItem('aralforge-backup-job')
    localStorage.removeItem('aralforge-backup-downloaded-job')
  })
  await page.getByRole('link', { name: 'View E2E-001', exact: true }).click()
  const dialog = page.locator('.students-page')
  await dialog.getByRole('tab', { name: 'Attempts', exact: true }).click()
  await expect(dialog.getByText('Create and download a fresh full backup from the admin overview before resetting attempts.')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Reset attempts', exact: true })).toBeDisabled()
})

test('add student preserves validation inputs and shows credentials', async ({ page }) => {
  await openStudents(page)
  const studentNumber = `E2E-NEW-${randomUUID().slice(0, 8)}`
  await page.getByLabel('Search students', { exact: true }).fill(studentNumber)
  await expect(page.getByRole('heading', { name: 'No matching students' })).toBeVisible()
  await page.getByRole('button', { name: 'Add student', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add student' })
  await dialog.getByLabel('Student number', { exact: true }).fill('E2E-001')
  await dialog.getByLabel('First name', { exact: true }).fill('New')
  await dialog.getByLabel('Middle name (optional)').fill('Middle')
  await dialog.getByLabel('Last name', { exact: true }).fill('Student')
  await dialog.getByRole('button', { name: 'Create student' }).click()
  await expect(dialog.getByLabel('Student number', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByLabel('First name', { exact: true })).toHaveValue('New')

  await dialog.getByLabel('Student number', { exact: true }).fill(studentNumber)
  await dialog.getByRole('button', { name: 'Create student' }).click()
  await expect(dialog.getByRole('heading', { name: 'Student account created' })).toBeVisible()
  await expect(dialog.locator('dd')).toHaveText(studentNumber)
  await dialog.getByRole('button', { name: 'Close student panel' }).click()
  await expect(page.locator('.students-table tbody tr')).toHaveCount(1)
  await expect(page.locator('.students-table')).toContainText(studentNumber)
  await expect(page.getByRole('link', { name: `View ${studentNumber}`, exact: true })).toBeVisible()
  await page.getByRole('link', { name: `View ${studentNumber}`, exact: true }).click()
  const details = page.locator('.students-page')
  await details.getByRole('tab', { name: 'Details', exact: true }).click()
  const email = `updated-${randomUUID().slice(0, 8)}@example.test`
  await details.getByRole('form', { name: 'Account details' }).getByLabel('Email').fill(email)
  await details.getByRole('form', { name: 'Account details' }).getByRole('button', { name: 'Save changes' }).click()
  await expect(details.getByRole('status')).toContainText('Account details saved.')
  await details.getByRole('link', { name: 'Back to students' }).click()
  await expect(page.locator('.students-table')).toContainText(email)
})

test('repeat searches reuse fresh results and profile filters get separate cache entries', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/accounts/students/?')) requests.push(request.url())
  })
  await openStudents(page)
  const search = page.getByLabel('Search students', { exact: true })
  const count = (term: string, status = 'all') => requests.filter((request) => {
    const params = new URL(request).searchParams
    return params.get('search') === term && params.get('status') === status
  }).length
  await search.fill('E2E-001')
  await expect.poll(() => count('E2E-001')).toBe(1)
  await expect(page.getByRole('link', { name: 'View E2E-001' })).toBeVisible()
  expect(count('E2E-001')).toBe(1)
  await search.fill('E2E-002')
  await expect.poll(() => count('E2E-002')).toBe(1)
  await expect(page.getByRole('link', { name: 'View E2E-002' })).toBeVisible()
  await search.fill('E2E-001')
  await expect(page.getByRole('link', { name: 'View E2E-001' })).toBeVisible()
  expect(count('E2E-001')).toBe(1)
  await page.getByLabel('Profile status').selectOption('inactive')
  await expect.poll(() => count('E2E-001', 'inactive')).toBe(1)
  await expect(page.getByRole('heading', { name: 'No matching students' })).toBeVisible()
  expect(count('E2E-001', 'inactive')).toBe(1)
  await page.getByLabel('Profile status').selectOption('all')
  await expect(page.getByRole('link', { name: 'View E2E-001' })).toBeVisible()
  expect(count('E2E-001')).toBe(1)
})

test('a search older than one hour refreshes when revisited', async ({ page }) => {
  await openStudents(page)
  await page.clock.install()
  const requests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/accounts/students/?')) requests.push(request.url())
  })
  const count = (term: string) => requests.filter((request) => new URL(request).searchParams.get('search') === term).length
  const search = page.getByLabel('Search students', { exact: true })
  await search.fill('E2E-001')
  await expect.poll(() => count('E2E-001')).toBe(1)
  await expect(page.getByRole('link', { name: 'View E2E-001' })).toBeVisible()
  expect(count('E2E-001')).toBe(1)
  await search.fill('E2E-002')
  await expect.poll(() => count('E2E-002')).toBe(1)
  await expect(page.getByRole('link', { name: 'View E2E-002' })).toBeVisible()
  await page.clock.fastForward(3_600_001)
  await search.fill('E2E-001')
  await expect.poll(() => count('E2E-001')).toBe(2)
})

test('server pagination and profile filtering preserve distinct account status', async ({ page }) => {
  let pageTwo = false
  const profile = (id: number, active: boolean) => ({ id, user: id, student_number: `TEST-${id}`, is_active: active, joined_at: '',
    user_detail: { id, username: `TEST-${id}`, first_name: 'Test', middle_name: 'Middle', last_name: String(id), full_name: `Test Middle ${id}`, email: '', role: 'STUDENT', is_active: false } })
  await page.route('**/api/accounts/students/?*', async (route) => {
    const url = new URL(route.request().url())
    const search = url.searchParams.get('search')
    const inactive = url.searchParams.get('status') === 'inactive'
    const cursor = url.searchParams.get('cursor')
    if (cursor === 'page-two') pageTwo = true
    const results = search === 'missing' ? [] : search ? [profile(31, true)] : inactive ? [profile(32, false)] : cursor ? [profile(31, true)] : Array.from({ length: 30 }, (_, index) => profile(index + 1, true))
    await route.fulfill({ json: { count: 31, previous: null, next: !search && !inactive && !cursor ? 'http://127.0.0.1:8001/api/accounts/students/?pagination=cursor&cursor=page-two' : null, results } })
  })
  await openStudents(page)
  await expect(page.locator('.students-table')).toContainText('TEST-30')
  await page.getByRole('button', { name: 'Load more', exact: true }).click()
  await expect(page.locator('.students-table')).toContainText('TEST-31')
  expect(pageTwo).toBe(true)
  await page.getByLabel('Search students', { exact: true }).fill('Middle 31')
  await expect(page.locator('.students-table tbody tr')).toHaveCount(1)
  await expect(page.locator('td[data-label="Profile"]')).toHaveText('Active')
  await expect(page.locator('td[data-label="Account"]')).toHaveText('Inactive')
  await page.getByLabel('Search students', { exact: true }).fill('missing')
  await expect(page.getByRole('heading', { name: 'No matching students' })).toBeVisible()
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await page.getByLabel('Profile status').selectOption('inactive')
  await expect(page.locator('.students-table')).toContainText('TEST-32')
})

test('mobile list and add dialog keep focus and protect unsaved input', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openStudents(page)
  const heading = (await page.getByRole('heading', { name: 'Students' }).boundingBox())!
  const addButton = (await page.getByRole('button', { name: 'Add student', exact: true }).boundingBox())!
  expect(addButton.y).toBeGreaterThanOrEqual(heading.y + heading.height)
  expect((await page.locator('.students-page .page-header').boundingBox())!.height).toBeLessThanOrEqual(120)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await expect(page.getByRole('link', { name: 'View E2E-001', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Add student', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add student' })
  await dialog.getByLabel('First name', { exact: true }).fill('Unsaved')
  page.once('dialog', (prompt) => prompt.dismiss())
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('First name', { exact: true })).toHaveValue('Unsaved')
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  page.once('dialog', (prompt) => prompt.accept())
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: 'Add student', exact: true })).toBeFocused()
})

test('damaged names remain visible in the list and cannot be submitted', async ({ page }) => {
  await page.route('**/api/accounts/students/**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const payload = await response.json()
    const profiles = payload.results ?? [payload]
    for (const profile of profiles) {
      if (profile.student_number === 'E2E-001') {
        profile.user_detail.first_name = 'Espa\ufffdol'
        profile.user_detail.full_name = 'Espa\ufffdol Rivera'
      }
    }
    await route.fulfill({ response, json: payload })
  })
  await openStudents(page)
  await expect(page.locator('.students-table').getByText('Name needs correction.')).toBeVisible()
  await page.getByRole('button', { name: 'Add student', exact: true }).click()
  const form = page.getByRole('form', { name: 'New student' })
  await form.getByLabel('First name', { exact: true }).fill('Espa\ufffdol')
  await expect(form.getByLabel('First name', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await expect(form.getByRole('button', { name: 'Create student' })).toBeDisabled()
})

test('list exposes retry and an empty state without hiding creation', async ({ page }) => {
  let fail = true
  await page.route('**/api/accounts/students/?*', async (route) => {
    await route.fulfill(fail ? { status: 400, json: { detail: 'Students could not load.' } }
      : { json: { count: 0, next: null, previous: null, results: [] } })
  })
  await openStudents(page)
  await expect(page.getByRole('alert')).toContainText('Students could not load.')
  fail = false
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'No students yet' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add student', exact: true }).first()).toBeEnabled()
})
