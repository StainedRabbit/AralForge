import { expect, test, type Page } from '@playwright/test'

const screenshotRoot = 'test-results/visual-refresh'

async function assertNoViewportOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }))
  const overflowElements = dimensions.scrollWidth > dimensions.clientWidth + 1
    ? await page.evaluate(() => {
      const clientWidth = document.documentElement.clientWidth
      return Array.from(document.querySelectorAll<HTMLElement>('body *'))
        .map((element) => {
          const bounds = element.getBoundingClientRect()
          return {
            element: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${Array.from(element.classList).map((name) => `.${name}`).join('')}`,
            left: Math.round(bounds.left),
            right: Math.round(bounds.right),
            scrollWidth: element.scrollWidth,
          }
        })
        .filter(({ left, right }) => left < -1 || right > clientWidth + 1)
        .slice(0, 12)
    })
    : []
  expect(
    dimensions.scrollWidth,
    `Viewport overflow: ${JSON.stringify(overflowElements, null, 2)}`,
  ).toBeLessThanOrEqual(dimensions.clientWidth + 1)
}

async function signIn(page: Page, username: string) {
  await page.getByLabel('Student number').fill(username)
  await page.getByLabel('Password', { exact: true }).fill('e2e-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
}

async function selectTheme(page: Page, theme: 'Dark' | 'Light') {
  const appearance = page.locator('.sidebar .appearance-control__details')
  const isOpen = await appearance.evaluate((element) => (element as HTMLDetailsElement).open)
  if (!isOpen) await appearance.locator('summary').click()
  await page.locator('.sidebar').getByRole('button', { name: theme, exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme.toLowerCase())
  await appearance.locator('summary').click()
}

test('Modern Forge surfaces render across roles and responsive viewports', async ({ page }) => {
  test.setTimeout(90_000)
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const missingAssets: string[] = []
  let intentionalClassError = false

  page.on('console', (message) => {
    if (message.type() === 'error' && !intentionalClassError) consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (
      response.status() === 404 &&
      url.origin === 'http://127.0.0.1:4173' &&
      /\.(?:css|ico|js|png|svg|webp)$/i.test(url.pathname)
    ) {
      missingAssets.push(url.pathname)
    }
  })

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sign in to AralForge' })).toBeVisible()
  await expect(page.locator('img[src*="aralforge-login-illustration"]')).toBeVisible()
  await page.getByLabel('Student number').focus()
  const focusRing = await page.getByLabel('Student number').evaluate(
    (element) => getComputedStyle(element).boxShadow,
  )
  expect(focusRing).not.toBe('none')
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/login-desktop-1440x900.png` })

  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/login-mobile-390x844.png` })

  await page.setViewportSize({ width: 1440, height: 900 })
  await signIn(page, 'E2E-001')
  await page.waitForURL(/\/$/)
  const storageNotice = page.getByRole('button', { name: 'Got it' })
  if (await storageNotice.isVisible()) await storageNotice.click()
  await selectTheme(page, 'Dark')
  await expect(page.locator('.dashboard-hero h1')).toBeVisible()
  await expect(page.locator('img[src*="aralforge-dashboard-journey"]')).toBeVisible()
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-dashboard-desktop-1440x900.png` })

  await selectTheme(page, 'Light')
  await page.screenshot({ path: `${screenshotRoot}/student-dashboard-light-desktop-1440x900.png` })
  await selectTheme(page, 'Dark')

  await page.setViewportSize({ width: 360, height: 800 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-dashboard-mobile-360x800.png` })

  await page.goto('/modules')
  await expect(page.getByRole('heading', { name: 'Modules' })).toBeVisible()
  const moduleCard = page.locator('.student-module-card').filter({
    has: page.getByRole('heading', { name: 'E2E Resume Learning Module' }),
  })
  await expect(page.locator('.student-module-library')).toBeVisible()
  await expect(moduleCard).toBeVisible()
  const moduleSearch = page.getByRole('searchbox', { name: 'Search modules' })
  await expect(moduleSearch).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await moduleSearch.fill('no matching module exists')
  await expect(page.getByText('No matching modules')).toBeVisible()
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-modules-empty-search-dark-1440x900.png` })
  await moduleSearch.fill('')
  await page.setViewportSize({ width: 768, height: 1024 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-modules-tablet-768x1024.png` })

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: `${screenshotRoot}/student-modules-dark-desktop-1440x900.png` })
  await selectTheme(page, 'Light')
  await page.screenshot({ path: `${screenshotRoot}/student-modules-light-desktop-1440x900.png` })
  await selectTheme(page, 'Dark')

  const lessonHref = await moduleCard.getByRole('link').getAttribute('href')
  expect(lessonHref).toBeTruthy()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(lessonHref!)
  await expect(page.locator('.student-lesson-reader')).toBeVisible()
  const lessonPanel = page.locator('.student-lesson-material')
  await expect(lessonPanel).toBeVisible()
  expect(await lessonPanel.evaluate((element) => {
    const styles = getComputedStyle(element)
    return styles.overflowY === 'visible' && element.scrollWidth <= element.clientWidth + 1
  })).toBe(true)
  const focusModeButton = page.getByRole('button', { name: 'Focus mode', exact: true })
  await focusModeButton.click()
  await expect(page.locator('body')).toHaveClass(/student-focus-active/)
  await expect(page.locator('.student-focus-toolbar')).toBeVisible()
  await expect(page.locator('.sidebar')).toBeHidden()
  await expect(page.locator('.page-header')).toBeHidden()
  await expect(page.locator('.floating-lesson-nav--top')).toBeHidden()
  await expect(page.locator('.module-lesson-strip')).toBeHidden()
  await expect(page.locator('.lesson-section-nav')).toBeVisible()
  await expect.poll(() => page.locator('.student-focus-toolbar').evaluate((element) => getComputedStyle(element).position)).toBe('static')
  await expect.poll(() => page.locator('.lesson-section-nav').evaluate((element) => getComputedStyle(element).position)).toBe('static')
  await page.setViewportSize({ width: 1440, height: 500 })
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  await expect.poll(() => page.locator('.student-focus-toolbar').evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThan(0)
  await expect.poll(() => page.locator('.lesson-section-nav').evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThan(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.keyboard.press('Escape')
  await expect(page.locator('body')).not.toHaveClass(/student-focus-active/)
  await expect(focusModeButton).toBeFocused()
  await focusModeButton.click()
  await page.getByRole('button', { name: 'Exit focus mode' }).click()
  await expect(page.locator('body')).not.toHaveClass(/student-focus-active/)
  await expect(focusModeButton).toBeFocused()

  await page.setViewportSize({ width: 430, height: 932 })
  await focusModeButton.click()
  await expect(page.locator('.student-focus-toolbar')).toBeVisible()
  await expect.poll(() => page.locator('.student-focus-toolbar').evaluate((element) => getComputedStyle(element).position)).toBe('static')
  await expect.poll(() => page.locator('.lesson-section-nav').evaluate((element) => getComputedStyle(element).position)).toBe('static')
  await page.setViewportSize({ width: 430, height: 500 })
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  await expect.poll(() => page.locator('.student-focus-toolbar').evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThan(0)
  await expect.poll(() => page.locator('.lesson-section-nav').evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThan(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.setViewportSize({ width: 430, height: 932 })
  await assertNoViewportOverflow(page)
  await page.getByRole('button', { name: 'Exit focus mode' }).click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-lesson-desktop-1440x900.png` })

  await page.setViewportSize({ width: 768, height: 1024 })
  expect(await lessonPanel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-lesson-tablet-768x1024.png` })

  await page.setViewportSize({ width: 430, height: 932 })
  expect(await lessonPanel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/student-lesson-mobile-430x932.png` })

  await page.goto('/modules')
  await expect(page.locator('.student-module-library')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoViewportOverflow(page)
  await expect(page.locator('.mobile-tabbar')).toBeVisible()
  await page.screenshot({ path: `${screenshotRoot}/student-modules-mobile-390x844.png` })

  await page.getByRole('button', { name: 'More navigation', exact: true }).click()
  await page.screenshot({ path: `${screenshotRoot}/student-more-sheet-mobile-390x844.png` })
  await page.locator('.mobile-more[role="dialog"]').getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.locator('.logout-confirmation').getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in to AralForge' })).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await signIn(page, 'e2e-teacher')
  await page.waitForURL(/\/admin(?:\/)?$/)
  await selectTheme(page, 'Light')
  await expect(page.getByRole('heading', { name: /Welcome back/ })).toBeVisible()
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-dashboard-desktop-1440x900.png` })

  await page.setViewportSize({ width: 430, height: 932 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-dashboard-mobile-430x932.png` })
  await page.getByRole('button', { name: 'More navigation', exact: true }).click()
  await page.screenshot({ path: `${screenshotRoot}/teacher-more-sheet-mobile-430x932.png` })
  await page.keyboard.press('Escape')

  await page.goto('/admin/classes')
  await expect(page.getByRole('heading', { name: 'Classes' })).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  const classListRequest = /\/api\/subjects\/subject-schedules\/\?/
  intentionalClassError = true
  await page.route(classListRequest, (route) => route.fulfill({ status: 503, json: { detail: 'Temporary visual test error.' } }))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Retry classes' })).toBeVisible()
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-classes-error-light-1440x900.png` })
  await page.unroute(classListRequest)
  intentionalClassError = false
  await page.getByRole('button', { name: 'Retry classes' }).click()
  await expect(page.locator('.class-list__item').first()).toBeVisible()
  await page.setViewportSize({ width: 768, height: 1024 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-classes-tablet-768x1024.png` })
  await expect(page.getByRole('button', { name: /Attendance/ })).toBeDisabled()
  await page.screenshot({ path: `${screenshotRoot}/teacher-classes-disabled-actions-light-768x1024.png` })

  await page.setViewportSize({ width: 1440, height: 900 })
  await selectTheme(page, 'Dark')
  await page.screenshot({ path: `${screenshotRoot}/teacher-classes-dark-desktop-1440x900.png` })

  await page.locator('.class-list__item').filter({ hasText: 'E2E101' }).click()
  await expect(page.getByRole('heading', { name: 'Roster' })).toBeVisible()
  const alexRow = page.getByRole('row').filter({ hasText: 'Alex Rivera' })
  await alexRow.getByRole('button', { name: 'More actions for Alex Rivera' }).click()
  await page.getByRole('menuitem', { name: 'Modules' }).click()
  const moduleAccessDialog = page.getByRole('dialog', { name: 'Module Access' })
  const moduleAccessBody = moduleAccessDialog.locator('.student-module-access-dialog__body')
  const moduleAccessClose = moduleAccessDialog.locator('.attendance-modal__header button')
  await expect(moduleAccessDialog.getByRole('heading', { name: 'Activate Module Access' })).toBeVisible()
  expect(await moduleAccessDialog.locator('.student-module-access-dialog').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgb(24, 36, 55)')
  await expect(moduleAccessDialog.locator('.student-module-grant-form select')).toBeVisible()
  await expect(moduleAccessDialog.getByLabel('Access expires', { exact: true })).toBeVisible()
  await expect(moduleAccessDialog.getByLabel('Note', { exact: true })).toBeVisible()
  await moduleAccessDialog.locator('.student-module-grant-form select').focus()
  await page.keyboard.press('Tab')
  const focusedAccessField = moduleAccessDialog.locator(':focus-visible')
  expect(await focusedAccessField.count()).toBeGreaterThan(0)
  expect(await focusedAccessField.first().evaluate((element) => getComputedStyle(element).outlineStyle)).toBe('solid')
  await page.screenshot({ path: `${screenshotRoot}/teacher-module-access-dark-desktop-1440x900.png` })
  await page.setViewportSize({ width: 390, height: 844 })
  await moduleAccessBody.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(moduleAccessClose).toBeVisible()
  await moduleAccessDialog.getByRole('button', { name: 'Activate Access' }).scrollIntoViewIfNeeded()
  await expect(moduleAccessDialog.getByRole('button', { name: 'Activate Access' })).toBeVisible()
  await assertNoViewportOverflow(page)
  await moduleAccessBody.evaluate((element) => { element.scrollTop = 0 })
  await page.screenshot({ path: `${screenshotRoot}/teacher-module-access-dark-mobile-390x844.png` })
  await moduleAccessClose.click()
  await expect(moduleAccessDialog).toBeHidden()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => {
    Array.from(document.querySelectorAll('h2')).find((heading) => heading.textContent === 'Roster')?.scrollIntoView()
  })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-roster-mobile-390x844.png` })

  await page.goto('/admin/modules')
  await expect(page.getByLabel('Subject')).toBeVisible()
  await page.getByLabel('Subject').selectOption({ label: 'E2E102 - Database Systems' })
  await expect(page.getByRole('heading', { name: 'Resume Topic' })).toBeVisible()
  await page.setViewportSize({ width: 430, height: 932 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-modules-mobile-430x932.png` })
  await page.locator('summary').filter({ hasText: 'Manage' }).click()
  const editModule = page.getByRole('link', { name: 'Edit Module' }).first()
  if (await editModule.count()) {
    await editModule.click()
    await expect(page.getByLabel('Title')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save module' })).toBeVisible()
    const stickyActionsClearNavigation = await page.evaluate(() => {
      const save = document.querySelector<HTMLElement>('.lesson-editor__actions')
      const navigation = document.querySelector<HTMLElement>('.mobile-tabbar')
      return Boolean(save && navigation && save.getBoundingClientRect().bottom <= navigation.getBoundingClientRect().top)
    })
    expect(stickyActionsClearNavigation).toBe(true)
    await assertNoViewportOverflow(page)
    await page.screenshot({ path: `${screenshotRoot}/teacher-module-editor-mobile-430x932.png` })
  }

  await page.goto('/admin/gradebook')
  await expect(page.getByRole('heading', { name: 'Gradebook', exact: true })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await page.setViewportSize({ width: 390, height: 844 })
  await assertNoViewportOverflow(page)
  await page.screenshot({ path: `${screenshotRoot}/teacher-gradebook-mobile-390x844.png` })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: `${screenshotRoot}/teacher-gradebook-dark-desktop-1440x900.png` })
  await selectTheme(page, 'Light')
  await page.screenshot({ path: `${screenshotRoot}/teacher-gradebook-light-desktop-1440x900.png` })

  const brokenImages = await page.locator('img').evaluateAll((images) =>
    images
      .filter((image) => !(image as HTMLImageElement).complete || (image as HTMLImageElement).naturalWidth === 0)
      .map((image) => (image as HTMLImageElement).currentSrc),
  )
  expect(brokenImages).toEqual([])
  expect(missingAssets).toEqual([])
  expect(pageErrors).toEqual([])
  expect(consoleErrors).toEqual([])
})
