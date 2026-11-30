/**
 * W4 工单域冒烟：列表页渲染（admin 经 ticket_list 菜单可达）+ 筛选区 + 详情跳转链路
 * （2026-10-08 筛选与导航批；第18项已应用筛选切片适配——筛选改草稿/应用两态：
 * fill 只落草稿，「应用筛选」才发已应用查询；标题详情入口=RouterLink（.el-link 已废），
 * 链接携带本次会话历史状态。断言以本次创建工单的唯一标题为稳定身份，防重名误选。）
 */
import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { api, apiLogin, loadState } from './helpers'
import { uiLogin } from './ui'

test('W4 冒烟：工单列表渲染+已应用关键字筛选+标题链接进详情', async ({ page }) => {
  const state = loadState()
  const setup = await apiLogin(state.admin.employeeNo, state.admin.password, 'w4-setup')
  const h = { token: setup.env!.data.access_token } as const
  await uiLogin(page, state.admin.employeeNo, state.admin.password)
  await page.goto('/#/tickets')

  // 表头渲染（工单列表页在位——种子工单由 globalSetup/历史 E2E 造过则见行，无则空态）
  await expect(page.getByRole('columnheader', { name: '标题' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '状态' })).toBeVisible()

  // 状态筛选控件在位（六态下拉）+ 新批筛选控件在位（优先级/关键字）
  await page.locator('.filter-bar .el-select').nth(1).click()  // 状态下拉（2026-10-30 FilterBar 批：form-item div 化，按序定位）
  await expect(page.getByRole('option', { name: '已关闭' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.filter-bar .el-select').nth(2)).toBeVisible()  // 优先级下拉
  await expect(page.getByPlaceholder('标题 / 工单号')).toBeVisible()
  // 2026-10-30 FilterBar 批适配：勾选组在折叠阈值外——先展开（顺带覆盖切换钮）
  await page.locator('.filter-collapse-toggle').click()
  await expect(page.locator('.el-checkbox').filter({ hasText: '只看我处理的' })).toBeVisible()
  await expect(page.locator('.el-checkbox').filter({ hasText: '我发起的' })).toBeVisible()
  // 已应用筛选切片：草稿/应用两态的提交靶点在位
  await expect(page.getByRole('button', { name: '应用筛选', exact: true })).toBeVisible()

  // 四轮审计：造真单+断言标题文本。标题含本次运行随机 token=测试独有身份
  //（2026-11-03 dev 库 incident 类型 impact_scope（select）转必填——建单须带，字段保留）
  const token = randomUUID().slice(0, 8)
  const title = `W4 冒烟 ${token}`
  const created = await api('/api/v1/tickets', {
    ...h, method: 'POST',
    body: { type_code: 'incident', title, org_id: '1', priority: 3, custom_data: { impact_scope: '单个部门' } },
  })
  expect(created.env!.code).toBe(0)
  const tid = (created.env!.data as { id: string }).id
  await page.goto(`/#/tickets/${tid}`)
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 })

  // 2026-10-08 批：关键字筛选真数据命中 + 标题链接进详情（已应用筛选切片适配）——
  // fill 只改草稿不发请求：点击「应用筛选」前注册监听，按 GET + 精确 /api/v1/tickets
  // pathname + 已应用 keyword 识别本次列表响应（排除主页/详情/建单/旧请求），
  // 断言成功且响应行含本次 tid，再以唯一标题的精确可访问名称定位链接
  await page.goto('/#/tickets')
  await page.getByPlaceholder('标题 / 工单号').fill(title)
  const appliedListResponse = page.waitForResponse(resp => {
    const request = resp.request()
    const url = new URL(request.url())
    return request.method() === 'GET'
      && url.pathname === '/api/v1/tickets'
      && url.searchParams.get('keyword') === title
  })
  await page.getByRole('button', { name: '应用筛选', exact: true }).click()
  const response = await appliedListResponse
  expect(response.ok()).toBeTruthy()
  const matched = (await response.json()) as { data?: { list?: Array<{ id?: string }> } }
  expect(matched.data?.list?.some(row => row.id === tid)).toBeTruthy()

  // 定位限定在结果行内：行含唯一标题，行内再按精确可访问名称取链接（防脱离结果行的
  // 同名链接命中）
  const resultRow = page.getByRole('row').filter({ hasText: title })
  const rowLink = resultRow.getByRole('link', { name: title, exact: true })
  await expect(rowLink).toBeVisible()
  await expect(rowLink).toHaveAttribute('href', new RegExp(`/tickets/${tid}$`))
  await rowLink.click()
  await expect(page).toHaveURL(new RegExp(`/tickets/${tid}$`))
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 })

  // 发起页占位可达
  await page.goto('/#/tickets/new')
  // 2026-10-30 卡片头收敛批适配：卡头已删——以表单挂载为可达断言
  await expect(page.getByRole('button', { name: '提交' })).toBeVisible()
})
