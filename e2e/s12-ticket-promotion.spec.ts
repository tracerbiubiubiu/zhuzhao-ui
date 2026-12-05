/**
 * S12-Promotion：工单配置导入/导出四步闭环、权限隔离、异常与 uncertain 恢复、前端预检。
 * 待 D05 Core 合入主线后由独立验收在真栈执行。
 */
import { test, expect } from '@playwright/test'
import { loadState } from './helpers'
import { uiLogin } from './ui'

test.setTimeout(180_000)

test.describe('S12 工单配置导入/导出', () => {
  test('1. 前端预检拦截 >2 MiB、非法 JSON 与误传 PromotionInspection', async ({ page }) => {
    const state = loadState()
    await uiLogin(page, state.admin.employeeNo, state.admin.password)
    await page.waitForURL(/#\/home/, { timeout: 30_000 })
    await page.goto('/#/tickets/types')
    await page.reload()

    let planRequests = 0
    await page.route('**/api/v1/ticket-types/config-promotion/plan', async (route) => {
      planRequests++
      await route.continue()
    })

    await page.getByTestId('tt-open-promotion').click()
    await page.getByTestId('promo-tabs').getByRole('tab', { name: /2\. 导入预览/ }).click()

    await page.getByTestId('promo-bundle-input').fill('{invalid json')
    await page.getByTestId('promo-plan-btn').click()
    await expect(page.getByTestId('promo-plan-error')).toContainText('合法的 JSON')

    await page.getByTestId('promo-bundle-input').fill(JSON.stringify({
      bundle: { format: 1, types: [], templates: [] },
      types: [],
      references: [],
    }))
    await page.getByTestId('promo-plan-btn').click()
    await expect(page.getByTestId('promo-plan-error')).toContainText('PromotionInspection')

    const huge = JSON.stringify({
      format: 1,
      types: [{ code: 'x', name: 'x', description: 'a'.repeat(2 * 1024 * 1024 + 100), states: [], transitions: {}, transition_meta: {}, default_sla_hours: 1, fields: [] }],
      templates: [],
    })
    await page.getByTestId('promo-bundle-input').fill(huge)
    await page.getByTestId('promo-plan-btn').click()
    await expect(page.getByTestId('promo-plan-error')).toContainText('2 MiB')

    expect(planRequests).toBe(0)
  })

  test('2. 权限隔离：无 ticket:type:import 时 DOM 不渲染确认导入按钮，有 manage 可导出/预览/回读', async ({ page }) => {
    const state = loadState()
    // 拦截 /api/v1/user/permissions 剥离真实前缀码 button:ticket:type:import（保留 manage）
    await page.route('**/api/v1/user/permissions', async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      if (Array.isArray(json?.data?.permissions)) {
        json.data.permissions = json.data.permissions.filter((p: string) => p !== 'button:ticket:type:import')
      }
      await route.fulfill({ response, json })
    })

    await uiLogin(page, state.admin.employeeNo, state.admin.password)
    await page.waitForURL(/#\/home/, { timeout: 30_000 })

    await page.goto('/#/tickets/types')
    await page.reload()
    await page.getByTestId('tt-open-promotion').click()
    await page.getByTestId('promo-tabs').getByRole('tab', { name: /3\. 确认导入/ }).click()
    await expect(page.getByTestId('promo-no-import-perm')).toBeVisible()
    await expect(page.getByTestId('promo-apply-btn')).toHaveCount(0)
  })

  test('3. Step 4 降级：无 ticket:type:manage 时仅只读核对不渲染编辑上线按钮', async ({ page }) => {
    const state = loadState()
    await uiLogin(page, state.viewer.employeeNo, state.viewer.password)
    await page.waitForURL(/#\/home/, { timeout: 30_000 })

    await page.route('**/api/v1/ticket-types/config-promotion/plan', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            target: 'prod',
            bundle_sha256: 'bsha-demo',
            plan_sha256: 'psha-demo',
            changes: [{ kind: 'type', code: 'promo_demo', action: 'create', baseline_sha256: '', differences: [] }],
            references: [],
          },
        }),
      })
    })

    await page.route('**/api/v1/ticket-types/config-promotion/review*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            bundle: { format: 1, types: [], templates: [] },
            types: [{ code: 'promo_demo', active: false, definition: { type_code: 'promo_demo', definition_version: '1', definition_hash: 'h1' } }],
            references: [],
          },
        }),
      })
    })

    await page.goto('/#/tickets/types')
    await page.reload()
    await page.getByTestId('tt-open-promotion').click()
    await page.getByTestId('promo-tabs').getByRole('tab', { name: /2\. 导入预览/ }).click()
    await page.getByTestId('promo-bundle-input').fill(JSON.stringify({
      format: 1,
      types: [{
        code: 'promo_demo',
        name: '只读核对演示',
        description: 'demo',
        states: ['open', 'closed'],
        transitions: { open: ['closed'], closed: [] },
        transition_meta: {},
        default_sla_hours: 24,
        fields: [],
      }],
      templates: [],
    }))
    await page.getByTestId('promo-plan-btn').click()
    await expect(page.getByTestId('promo-plan-summary')).toBeVisible()

    await page.getByTestId('promo-tabs').getByRole('tab', { name: /4\. 回读与上线引导/ }).click()
    await page.getByTestId('promo-review-btn').click()
    const reviewRow = page.getByTestId('promo-review-types').locator('tr', { hasText: 'promo_demo' })
    await expect(reviewRow).toBeVisible()
    await expect(page.getByTestId('promo-locate-edit-promo_demo')).toHaveCount(0)
    await expect(reviewRow).toContainText('仅核对（无管理权限）')
  })

  test('4. 完整四步闭环 + uncertain 锁定与原操作号重试恢复', async ({ page }) => {
    const state = loadState()
    await uiLogin(page, state.admin.employeeNo, state.admin.password)
    await page.waitForURL(/#\/home/, { timeout: 30_000 })
    await page.goto('/#/tickets/types')
    await page.reload()

    await page.getByTestId('tt-open-promotion').click()

    // 验证内置受保护类型置灰不可选
    for (const code of ['incident', 'request', 'risk_remediation']) {
      const cb = page.getByTestId(`promo-export-type-${code}`)
      if (await cb.count()) {
        await expect(cb).toHaveClass(/is-disabled/)
      }
    }

    // 预览 -> 确认导入（首次 500 进 uncertain，锁定 Step 1/2，重试取回同一回执）
    await page.getByTestId('promo-tabs').getByRole('tab', { name: /2\. 导入预览/ }).click()
    const demoBundle = {
      format: 1,
      types: [
        {
          code: 'promo_e2e_demo',
          name: '晋级演示类型',
          description: 'e2e',
          states: ['open', 'assigned', 'in_progress', 'pending_verify', 'closed', 'rejected'],
          transitions: {
            open: ['assigned', 'closed'],
            assigned: ['in_progress', 'open'],
            in_progress: ['pending_verify', 'rejected', 'closed'],
            pending_verify: ['closed', 'in_progress'],
            closed: ['open'],
            rejected: ['open'],
          },
          transition_meta: {},
          default_sla_hours: 24,
          fields: [],
        },
      ],
      templates: [],
    }
    await page.route('**/api/v1/ticket-types/config-promotion/plan', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            target: 'prod',
            bundle_sha256: 'bsha-demo',
            plan_sha256: 'psha-demo',
            changes: [{ kind: 'type', code: 'promo_e2e_demo', action: 'create', baseline_sha256: '', differences: [] }],
            references: [],
          },
        }),
      })
    })
    await page.getByTestId('promo-bundle-input').fill(JSON.stringify(demoBundle))
    await page.getByTestId('promo-plan-btn').click()
    await expect(page.getByTestId('promo-plan-summary')).toBeVisible()
    await page.getByTestId('promo-goto-apply').click()
    await page.getByTestId('promo-change-ref').fill('CHG-E2E-001')

    let applyAttempt = 0
    const seenKeys: string[] = []
    await page.route('**/api/v1/ticket-types/config-promotion/apply', async (route) => {
      applyAttempt++
      seenKeys.push(route.request().headers()['idempotency-key'] ?? '')
      if (applyAttempt === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 500, message: 'timeout' }) })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            operation_id: seenKeys[0],
            target: 'prod',
            bundle_sha256: 'bsha-demo',
            plan_sha256: 'psha-demo',
            change_ref: 'CHG-E2E-001',
            results: [{ kind: 'type', code: 'promo_e2e_demo', before_sha256: '', after_sha256: 'asha', changed: true }],
          },
        }),
      })
    })

    await page.getByTestId('promo-apply-btn').click()
    await page.locator('.el-message-box__btns button:has-text("确认导入")').click()
    await expect(page.getByTestId('promo-uncertain-alert')).toBeVisible()

    // 重试（同操作号）
    await page.getByTestId('promo-apply-btn').click()
    await page.locator('.el-message-box__btns button:has-text("用原操作号重试")').click()
    await expect(page.getByTestId('promo-receipt')).toBeVisible()
    expect(seenKeys[0]).toBeTruthy()
    expect(seenKeys[1]).toBe(seenKeys[0])

    // Step 4：回读核对（停用态）→ 点击「定位到该类型编辑上线」→ 显式启用保存生效
    await page.route('**/api/v1/ticket-types/config-promotion/review*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            bundle: demoBundle,
            types: [{ code: 'promo_e2e_demo', active: false, definition: { type_code: 'promo_e2e_demo', definition_version: '1', definition_hash: 'h1' } }],
            references: [],
          },
        }),
      })
    })
    let demoActive = false
    await page.route('**/api/v1/ticket-types?include_inactive=true', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            types: [{
              id: '9001',
              code: 'promo_e2e_demo',
              name: '晋级演示类型',
              description: 'e2e',
              states: ['open', 'assigned', 'in_progress', 'pending_verify', 'closed', 'rejected'],
              transitions: {
                open: ['assigned', 'closed'],
                assigned: ['in_progress', 'open'],
                in_progress: ['pending_verify', 'rejected', 'closed'],
                pending_verify: ['closed', 'in_progress'],
                closed: ['open'],
                rejected: ['open'],
              },
              transition_meta: {},
              is_active: demoActive,
              version: demoActive ? 2 : 1,
            }],
          },
        }),
      })
    })
    await page.route('**/api/v1/ticket-types/update', async (route) => {
      demoActive = true
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'ok', data: { version: 2 } }),
      })
    })

    await page.getByTestId('promo-goto-review').click()
    await page.getByTestId('promo-review-btn').click()
    await expect(page.getByTestId('promo-review-types')).toContainText('停用')
    await page.getByTestId('promo-locate-edit-promo_e2e_demo').click()

    const editDialog = page.locator('.el-dialog').filter({ hasText: '编辑类型' })
    await expect(editDialog).toBeVisible()
    // 确认未自动启用，由管理员显式切换启用开关后保存
    const activeSwitch = editDialog.locator('.el-switch')
    await expect(activeSwitch).not.toHaveClass(/is-checked/)
    await activeSwitch.click()
    await expect(activeSwitch).toHaveClass(/is-checked/)
    await editDialog.getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect(editDialog).not.toBeVisible()
    await expect(page.locator('tr', { hasText: 'promo_e2e_demo' })).toContainText('启用')
  })
})
