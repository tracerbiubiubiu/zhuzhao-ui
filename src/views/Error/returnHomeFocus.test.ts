import { expect, it, vi } from 'vitest'
import { setupPage } from '@/test/sfcHarness'
import source from './403.vue?raw'

/** 403「返回首页」接线：先记认焦意图再跳转（认焦本体在 utils 纯逻辑单测）。 */
it('返回首页先记录认焦意图再跳转工作台', () => {
  const push = vi.fn()
  const focus = { markHomeEntryFocus: vi.fn() }
  const { page } = setupPage(source, {
    'element-plus': { ElButton: {} },
    'vue-i18n': { useI18n: () => ({ t: (key: string) => key }) },
    'vue-router': { useRouter: () => ({ push }) },
    '@/router/routes': { HOME_PATH: '/home' },
    '@/utils/homeViewFocus': focus,
  })
  page.backHome()
  expect(focus.markHomeEntryFocus).toHaveBeenCalledTimes(1)
  expect(push).toHaveBeenCalledWith('/home')
})
