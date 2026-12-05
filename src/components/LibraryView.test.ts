import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import LibraryView from './LibraryView.vue'
import { useLibrary } from '../stores/library'
import type { Comic } from '../types'

function mountLibrary() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const lib = useLibrary()
  lib.comics = [
    { id: 'one', title: '第一本漫画', format: 'images', addedAt: 1, lastReadAt: 0, lastPosition: 0, tags: ['images'], source: { type: 'input', status: 'available' } },
    { id: 'two', title: '另一本漫画', format: 'pdf', addedAt: 2, lastReadAt: 0, lastPosition: 0, tags: ['pdf'], source: { type: 'input', status: 'available' } },
  ] as Comic[]
  const wrapper = mount(LibraryView, { global: { plugins: [pinia], stubs: { ComicCard: { props: ['comic'], template: '<button class="test-comic">{{ comic.title }}</button>' }, ComicCover: true } } })
  return { lib, wrapper }
}

describe('library filter recovery', () => {
  beforeEach(() => localStorage.clear())

  it('keeps shelf controls available when the source issues category has no books', async () => {
    const { lib, wrapper } = mountLibrary()
    const shelves = () => wrapper.get('[aria-label="智能书架与排序"]')
    await shelves().get('[aria-label="来源异常"]').trigger('click')
    expect(lib.filtered).toHaveLength(0)
    expect(wrapper.text()).toContain('没有找到匹配的漫画')
    expect(wrapper.findAll('.test-comic')).toHaveLength(0)
    await shelves().get('[aria-label="全部漫画"]').trigger('click')
    expect(lib.shelfFilter).toBe('all')
    expect(wrapper.findAll('.test-comic')).toHaveLength(2)
    wrapper.unmount()
  })

  it('clears search, tags and shelf category together while keeping the chosen sort order', async () => {
    const { lib, wrapper } = mountLibrary()
    lib.query = '不存在的漫画'
    lib.activeTag = 'pdf'
    lib.shelfFilter = 'source-issues'
    lib.sortMode = 'title'
    await flushPromises()
    await wrapper.get('.library-empty button').trigger('click')
    expect(lib.query).toBe('')
    expect(lib.activeTag).toBeNull()
    expect(lib.shelfFilter).toBe('all')
    expect(lib.sortMode).toBe('title')
    expect(wrapper.findAll('.test-comic')).toHaveLength(2)
    expect(JSON.parse(localStorage.getItem('mangareader.viewPrefs')!).shelfFilter).toBe('all')
    wrapper.unmount()
  })

  it('recovers from a previously saved empty shelf filter after reopening the library', async () => {
    localStorage.setItem('mangareader.viewPrefs', JSON.stringify({ shelfFilter: 'source-issues', sortMode: 'imported' }))
    const { lib, wrapper } = mountLibrary()
    expect(lib.filtered).toHaveLength(0)
    await wrapper.findAll('button').find(button => button.text() === '清除筛选')!.trigger('click')
    expect(wrapper.findAll('.test-comic')).toHaveLength(2)
    wrapper.unmount()
    const reloaded = mountLibrary()
    expect(reloaded.lib.shelfFilter).toBe('all')
    expect(reloaded.lib.sortMode).toBe('imported')
    expect(reloaded.wrapper.findAll('.test-comic')).toHaveLength(2)
    reloaded.wrapper.unmount()
  })
})

describe('batch pagination', () => {
  it('counts individual books when 121 books belong to one series, and resets after switching modes', async () => {
    localStorage.clear(); const pinia = createPinia(); setActivePinia(pinia)
    const lib = useLibrary()
    lib.comics = Array.from({ length: 121 }, (_, index) => ({ id: `${index}`, title: `第 ${index + 1} 话`, series: '同一个系列', format: 'images', addedAt: index, lastReadAt: 0, lastPosition: 0, tags: [], source: { type: 'input', status: 'available' } } as Comic))
    const wrapper = mount(LibraryView, { global: { plugins: [pinia], stubs: { ComicCard: { props: ['comic'], template: '<button class="test-comic">{{ comic.title }}</button>' }, ComicCover: true } } })
    await wrapper.get('[aria-label="书库管理"]').trigger('click')
    await wrapper.findAll('button').find(button => button.text().includes('批量管理'))!.trigger('click')
    expect(wrapper.findAll('.test-comic')).toHaveLength(120)
    const nav = wrapper.get('[aria-label="书库分页"]')
    expect(nav.text()).toContain('1 / 2')
    await nav.findAll('button')[1]!.trigger('click')
    expect(wrapper.findAll('.test-comic')).toHaveLength(1)
    expect(wrapper.text()).toContain('2 / 2')
    await wrapper.findAll('button').find(button => button.text() === '完成')!.trigger('click')
    await flushPromises()
    expect(wrapper.find('[aria-label="书库分页"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('library navigation and series', () => {
  beforeEach(() => localStorage.clear())

  it('expands a series in place and paginates its chapters without opening the reader', async () => {
    const { lib, wrapper } = mountLibrary()
    lib.comics = Array.from({ length: 121 }, (_, index) => ({ id: `chapter-${index}`, title: `同系列 第${index + 1}话`, series: '同系列', format: 'images', addedAt: index, lastReadAt: 0, lastPosition: 0, tags: [], source: { type: 'input', status: 'available' } } as Comic))
    await flushPromises()
    expect(wrapper.findAll('.series-card')).toHaveLength(1)
    expect(wrapper.findAll('.test-comic')).toHaveLength(0)
    await wrapper.get('.series-card').trigger('click')
    expect(wrapper.get('.series-card').attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('.test-comic')).toHaveLength(120)
    expect(wrapper.emitted('open')).toBeUndefined()
    await wrapper.get('[aria-label="同系列 分页"]').findAll('button')[1]!.trigger('click')
    expect(wrapper.findAll('.test-comic')).toHaveLength(1)
    await wrapper.get('[aria-label="收起 同系列"]').trigger('click')
    expect(wrapper.find('.series-detail').exists()).toBe(false)
    wrapper.unmount()
  })

  it('closes the compact sidebar after choosing a category and supports Escape', async () => {
    const { lib, wrapper } = mountLibrary()
    await wrapper.get('[aria-label="打开侧栏"]').trigger('click')
    expect(wrapper.get('aside').attributes('aria-modal')).toBe('true')
    expect(wrapper.get('.library-stage').attributes('inert')).toBe('true')
    await wrapper.get('[aria-label="阅读中"]').trigger('click')
    expect(lib.shelfFilter).toBe('reading')
    expect(wrapper.get('aside').attributes('aria-hidden')).toBe('true')
    await wrapper.get('[aria-label="打开侧栏"]').trigger('click')
    await wrapper.get('aside').trigger('keydown', { key: 'Escape' })
    expect(wrapper.get('[aria-label="打开侧栏"]').attributes('aria-expanded')).toBe('false')
    wrapper.unmount()
  })

  it('keeps the six recent books visible only outside filtering and batch selection', async () => {
    const { lib, wrapper } = mountLibrary()
    lib.comics = Array.from({ length: 7 }, (_, index) => ({ id: `recent-${index}`, title: `漫画 ${index}`, series: `系列 ${index}`, format: 'images', addedAt: index, lastReadAt: index + 1, lastPosition: 2, totalPages: 10, tags: [], source: { type: 'input', status: 'available' } } as Comic))
    await flushPromises()
    expect(wrapper.get('.recent-books').findAll('.test-comic')).toHaveLength(6)
    await wrapper.get('[aria-label="搜索漫画"]').setValue('漫画 1')
    expect(wrapper.find('.recent-section').exists()).toBe(false)
    lib.query = ''
    await wrapper.get('[aria-label="书库管理"]').trigger('click')
    await wrapper.findAll('button').find(button => button.text().includes('批量管理'))!.trigger('click')
    expect(wrapper.find('.recent-section').exists()).toBe(false)
    wrapper.unmount()
  })

  it('restores focus to the management trigger after closing a dialog opened from its menu', async () => {
    const { lib, wrapper } = mountLibrary()
    const statsMock = vi.spyOn(lib, 'readingStats').mockResolvedValue({ totalMs: 0, sessionCount: 0, avgSessionMs: 0, pagesTurned: 0, comicsTouched: 0, streakDays: 0, weekMs: 0, weekSessions: 0, daily: [], heatmap: [], topComics: [] })
    document.body.appendChild(wrapper.element)
    const trigger = wrapper.get('[aria-label="书库管理"]')
    ;(trigger.element as HTMLButtonElement).focus()
    await trigger.trigger('click')
    await wrapper.findAll('button').find(button => button.text().includes('阅读统计'))!.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="dialog"]').element.contains(document.activeElement)).toBe(true)
    await wrapper.get('[aria-label="关闭阅读统计"]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
    statsMock.mockRestore()
  })

  it('supports arrow navigation through the management menu and Escape returns to its trigger', async () => {
    const { wrapper } = mountLibrary()
    document.body.appendChild(wrapper.element)
    const trigger = wrapper.get('[aria-label="书库管理"]')
    ;(trigger.element as HTMLButtonElement).focus()
    await trigger.trigger('click')
    const items = wrapper.findAll('[role="menuitem"]')
    expect(document.activeElement).toBe(items[0]!.element)
    await items[0]!.trigger('keydown', { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items.at(-1)!.element)
    await items.at(-1)!.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
  })
})
