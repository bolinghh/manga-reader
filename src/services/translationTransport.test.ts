import { afterEach, describe, expect, it, vi } from 'vitest'
import { recognizeTranslation, requestService, translateBlocks } from './translation'
import { INDEX_TRANSLATE_ENDPOINT, INDEX_TRANSLATE_MODEL } from './indexTranslate'
import type { TranslationConfig } from '../types/translation'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn() }))
const config: TranslationConfig = { provider: 'mymemory', ocrEndpoint: 'http://127.0.0.1:8876', endpoint: '', model: '', apiKey: 'must-not-send', email: '', jsonMode: true, sourceLanguage: 'en', targetLanguage: 'zh-Hans', readingDirection: 'rtl' }
function jsonResponse(body: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(body))
  return { ok: true, body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }) }
}
afterEach(() => vi.unstubAllGlobals())
describe('image and text transport separation', () => {
  it('relays browser Tencent requests locally without sending the SecretKey', async () => {
    const body = { SourceText: 'こんにちは！', Source: 'ja', Target: 'zh', ProjectId: 0 }
    const signed = { authorization: 'signed-test-only', timestamp: '1234', region: 'ap-guangzhou' }
    const fetchMock = vi.fn(async (url, options) => {
      expect(String(url)).toBe('http://127.0.0.1:8876/translate/tencent')
      expect(options.headers.Authorization).toBeUndefined()
      const envelope = JSON.parse(options.body)
      expect(envelope.payload).toBe(JSON.stringify(body))
      expect(envelope.headers).toEqual(signed)
      expect(options.body).not.toContain('must-not-send')
      return jsonResponse({ Response: { TargetText: '你好！' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    await requestService('tencent', 'https://tmt.tencentcloudapi.com/', body, { ...config, provider: 'tencent' }, new AbortController().signal, signed)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('explains when the old local service lacks the Tencent bridge', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })))
    await expect(requestService('tencent', 'https://tmt.tencentcloudapi.com/', {}, config, new AbortController().signal)).rejects.toThrow('重启')
  })
  it('sends image bytes only to loopback OCR, then sends recognized text to MyMemory', async () => {
    const fetchMock = vi.fn(async (url, options) => {
      if (String(url) === 'http://127.0.0.1:8876/ocr') {
        expect(JSON.parse(options.body).image).toBe('data:image/jpeg;base64,TEST_ONLY_IMAGE')
        expect(options.headers.Authorization).toBeUndefined()
        return jsonResponse({ blocks: [{ source: 'Hello world!', box: [100, 100, 300, 200] }] })
      }
      const service = new URL(url)
      expect(service.origin).toBe('https://api.mymemory.translated.net')
      expect(service.searchParams.get('q')).toBe('Hello world!')
      expect(service.searchParams.get('langpair')).toBe('en|zh-CN')
      expect(options.body).toBeUndefined()
      expect(String(url)).not.toContain('TEST_ONLY_IMAGE')
      expect(String(url)).not.toContain('must-not-send')
      return jsonResponse({ responseStatus: 200, responseData: { translatedText: '你好，世界！' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const control = new AbortController()
    const recognized = await recognizeTranslation({ dataUrl: 'data:image/jpeg;base64,TEST_ONLY_IMAGE', width: 900, height: 1300 }, config, control.signal)
    const result = await translateBlocks(recognized, config, control.signal)
    expect(result[0].translation).toBe('你好，世界！')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('cancels OCR without making a cloud request', async () => {
    const control = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      control.abort()
      expect(options.signal.aborted).toBe(true)
      throw new DOMException('Aborted', 'AbortError')
    }))
    await expect(recognizeTranslation({ dataUrl: 'data:image/jpeg;base64,TEST_ONLY_IMAGE', width: 1, height: 1 }, config, control.signal)).rejects.toThrow('已取消')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('Index-Translate transport', () => {
  const indexConfig: TranslationConfig = { ...config, provider: 'indextranslate', endpoint: INDEX_TRANSLATE_ENDPOINT, model: INDEX_TRANSLATE_MODEL, apiKey: '', sourceLanguage: 'ja' }
  const block = (id: string, source: string, translation = '') => ({ id, source, translation, uncertain: false, rect: { x: 0, y: 0, width: 1, height: 1 } })

  it('sends text to the public API using the documented non-thinking prompt and matches dialogue IDs', async () => {
    const fetchMock = vi.fn(async (url, options) => {
      expect(String(url)).toBe('https://index-translate.bilibili.com/v1/chat/completions')
      expect(options.headers.Authorization).toBeUndefined()
      const request = JSON.parse(options.body)
      expect(request.model).toBe(INDEX_TRANSLATE_MODEL)
      expect(request.response_format).toBeUndefined()
      expect(request.chat_template_kwargs).toEqual({ enable_thinking: false })
      expect(request.messages).toHaveLength(1)
      expect(request.messages[0].role).toBe('user')
      expect(request.messages[0].content).toContain('翻译成简体中文')
      expect(request.messages[0].content).toContain('"b1":"こんにちは"')
      expect(request.messages[0].content).toContain('"b2":"ありがとう"')
      expect(options.body).not.toContain('data:image')
      return jsonResponse({ choices: [{ message: { content: '<think>已处理</think>\n```json\n{"b2":"谢谢","b1":"你好"}\n```' } }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await translateBlocks([block('b1', 'こんにちは'), block('b2', 'ありがとう')], indexConfig, new AbortController().signal)
    expect(result.map(item => item.translation)).toEqual(['你好', '谢谢'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps earlier translations when only one corrected dialogue needs translation', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body)
      expect(request.messages[0].content).toContain('"b2":"こんばんは"')
      expect(request.messages[0].content).toContain('"b1":"こんにちは"')
      return jsonResponse({ choices: [{ message: { content: '{"b2":"晚上好"}' } }] })
    }))
    const result = await translateBlocks([block('b1', 'こんにちは', '你好'), block('b2', 'こんばんは')], indexConfig, new AbortController().signal, 'b2')
    expect(result.map(item => item.translation)).toEqual(['你好', '晚上好'])
  })

  it('accepts a direct translation when the model omits JSON for a single bubble', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ choices: [{ message: { content: '你好！' } }] })))
    const result = await translateBlocks([block('b1', 'こんにちは！')], indexConfig, new AbortController().signal)
    expect(result[0]!.translation).toBe('你好！')
  })

  it('reports completed batches so long pages can resume without translating finished dialogue again', async () => {
    const progress = vi.fn()
    const fetchMock = vi.fn(async (_url, options) => {
      const prompt = JSON.parse(options.body).messages[0].content as string
      const source = JSON.parse(prompt.split('【源文】\n')[1]!.split('\n\n【约束要求】')[0]!) as Record<string, string>
      expect(Object.keys(source).length).toBeLessThanOrEqual(16)
      return jsonResponse({ choices: [{ message: { content: JSON.stringify(Object.fromEntries(Object.keys(source).map(id => [id, `译${id}`]))) } }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const blocks = Array.from({ length: 17 }, (_, index) => block(`b${index + 1}`, `原文${index + 1}`))
    const result = await translateBlocks(blocks, indexConfig, new AbortController().signal, undefined, progress)
    expect(result.map(item => item.translation)).toEqual(blocks.map(item => `译${item.id}`))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(progress).toHaveBeenCalledTimes(2)
    expect(progress.mock.calls[0]![0].filter((item: { translation: string }) => item.translation)).toHaveLength(16)
  })

  it('rejects incomplete model output before saving a batch', async () => {
    const progress = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ choices: [{ message: { content: '{"b1":"你好"}' } }] })))
    await expect(translateBlocks([block('b1', 'こんにちは'), block('b2', 'ありがとう')], indexConfig, new AbortController().signal, undefined, progress)).rejects.toThrow('不完整')
    expect(progress).not.toHaveBeenCalled()
  })
})
