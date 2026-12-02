/**
 * 页签「重新加载」页内刷新注册表（最小内存接线——随组件实例登记/释放，
 * 不持久化、不跨身份保留任何数据）。
 *
 * 语义：TagsView 对**当前活跃**页签刷新时，若该路由名已有页面登记的页内刷新钩子，
 * 则由页面按其当前生效条件自读一次（不清 keep-alive 缓存、不走 /redirect 重入，
 * 读失败由页面既有失败恢复承载，不自动回退重入）；未登记路由保持原 /redirect
 * 刷新分支不变。登记归属按最后登记者接管：释放仅移除自己仍是登记者的那一条，
 * 旧实例迟到的释放不会摘掉新实例的登记。
 */
export type TagRefreshHook = () => void | Promise<void>

const hooks = new Map<string, TagRefreshHook>()

/** 页面在自身 setup 作用域内登记（配合 onScopeDispose 释放），返回释放函数 */
export function registerTagRefresh(name: string, hook: TagRefreshHook): () => void {
  hooks.set(name, hook)
  return () => {
    if (hooks.get(name) === hook) hooks.delete(name)
  }
}

/** TagsView 刷新当前活跃页签时查询页内刷新钩子（无登记=未接入，走原刷新分支） */
export function lookupTagRefresh(name: unknown): TagRefreshHook | undefined {
  return typeof name === 'string' ? hooks.get(name) : undefined
}
