import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { isTauri } from '@tauri-apps/api/core'
import type { TranslationConfig } from '../types/translation'
import { INDEX_TRANSLATE_ENDPOINT, INDEX_TRANSLATE_MODEL } from '../services/indexTranslate'
import { clearAllStoredCredentials, getStoredCredential, setStoredCredential, type CredentialKey } from '../services/credentials'

export function providerCredentialKey(provider: TranslationConfig['provider']): CredentialKey {
  return provider === 'mymemory' ? 'mymemory-email' : provider
}

export const translationProviders = [
  { value: 'mymemory', label: 'MyMemory · 无需密钥', hint: '匿名每天 5,000 字符；可选提供邮箱提高额度。需要指定原文语言。', url: 'https://mymemory.translated.net/doc/usagelimits.php' },
  { value: 'tencent', label: '腾讯云 · 每月免费额度', hint: '文本翻译每月 500 万字符；需开通服务并填写 SecretId、SecretKey。', url: 'https://cloud.tencent.com/document/product/551/35017' },
  { value: 'deepl', label: 'DeepL API Free', hint: '每月 50 万字符；需注册 API Free 并获取密钥。', url: 'https://support.deepl.com/hc/en-us/articles/360021200939-DeepL-API-plans' },
  { value: 'libretranslate', label: 'LibreTranslate · 自托管', hint: '开源服务可在本机免费部署；公共服务的额度与密钥要求由运营者决定。', url: 'https://github.com/LibreTranslate/LibreTranslate' },
  { value: 'compatible', label: '兼容 API · 文字模型', hint: '保留自定义服务，只需支持文字输入；收费与额度由服务商决定。', url: '' },
  { value: 'indextranslate', label: 'Index-Translate · 在线或本地', hint: '默认使用官方免费接口，也可填写本机部署的服务地址和模型；免费接口的额度与稳定性以官方说明为准。', url: 'https://github.com/bilibili/Index-Translate' },
] as const

export const translationLanguages = [
  { value: 'auto', label: '自动识别' }, { value: 'ja', label: '日语' },
  { value: 'en', label: '英语' }, { value: 'ko', label: '韩语' },
  { value: 'zh-Hans', label: '简体中文' }, { value: 'zh-Hant', label: '繁体中文' },
  { value: 'fr', label: '法语' }, { value: 'es', label: '西班牙语' }, { value: 'de', label: '德语' },
]
export const useTranslationSettings = defineStore('translationSettings', () => {
  let saved: {
    provider?: TranslationConfig['provider']; ocrEndpoint?: string; ocrDetector?: TranslationConfig['ocrDetector']; ocrInpainter?: TranslationConfig['ocrInpainter']
    ocrExecutionProvider?: TranslationConfig['ocrExecutionProvider']; endpoint?: string; model?: string; indexEndpoint?: string; indexModel?: string
    jsonMode?: boolean; secretId?: string; region?: string; rememberCredentials?: boolean; autoTranslate?: boolean; prefetchNext?: boolean; defaultTypesetFont?: string
  } = {}
  try { saved = JSON.parse(localStorage.getItem('mangareader.translationSettings') || '{}') || {} } catch { /* defaults */ }
  const endpoint = ref(typeof saved.endpoint === 'string' ? saved.endpoint : '')
  const model = ref(typeof saved.model === 'string' ? saved.model : '')
  const indexEndpoint = ref(typeof saved.indexEndpoint === 'string' ? saved.indexEndpoint : INDEX_TRANSLATE_ENDPOINT)
  const indexModel = ref(typeof saved.indexModel === 'string' ? saved.indexModel : INDEX_TRANSLATE_MODEL)
  const jsonMode = ref(saved.jsonMode !== false)
  const provider = ref<TranslationConfig['provider']>(translationProviders.some((item) => item.value === saved.provider) ? saved.provider! : saved.endpoint && saved.model ? 'compatible' : 'mymemory')
  const ocrEndpoint = ref(typeof saved.ocrEndpoint === 'string' ? saved.ocrEndpoint : 'http://127.0.0.1:8876')
  const ocrDetector = ref<'auto' | 'rapidocr' | 'ctd'>(saved.ocrDetector === 'rapidocr' || saved.ocrDetector === 'ctd' ? saved.ocrDetector : 'auto')
  const ocrInpainter = ref<'auto' | 'telea' | 'lama'>(saved.ocrInpainter === 'telea' || saved.ocrInpainter === 'lama' ? saved.ocrInpainter : 'auto')
  const ocrExecutionProvider = ref<'auto' | 'gpu' | 'cpu'>(saved.ocrExecutionProvider === 'gpu' || saved.ocrExecutionProvider === 'cpu' ? saved.ocrExecutionProvider : 'auto')
  const secretId = ref(typeof saved.secretId === 'string' ? saved.secretId : '')
  const region = ref(typeof saved.region === 'string' ? saved.region : 'ap-guangzhou')
  const rememberCredentials = ref(saved.rememberCredentials === true)
  const autoTranslate = ref(saved.autoTranslate === true)
  const prefetchNext = ref(saved.prefetchNext === true)
  const defaultTypesetFont = ref(typeof saved.defaultTypesetFont === 'string' && saved.defaultTypesetFont ? saved.defaultTypesetFont : 'default')
  const email = ref('')
  const apiKey = ref('') // Deliberately kept out of localStorage/IndexedDB; optionally stored in OS keyring.
  const indexApiKey = ref('')
  const ready = computed(() => !!ocrEndpoint.value.trim() && (provider.value === 'compatible' ? !!endpoint.value.trim() && !!model.value.trim() : provider.value === 'indextranslate' ? !!indexEndpoint.value.trim() && !!indexModel.value.trim() : provider.value === 'libretranslate' ? !!endpoint.value.trim() : true))

  async function loadStoredCredentials() {
    if (!isTauri() || !rememberCredentials.value) return
    const [storedProviderKey, storedIndexKey, storedEmail] = await Promise.all([
      provider.value !== 'mymemory' && provider.value !== 'indextranslate' ? getStoredCredential(providerCredentialKey(provider.value)) : Promise.resolve(''),
      getStoredCredential('indextranslate'),
      getStoredCredential('mymemory-email'),
    ])
    if (storedProviderKey && !apiKey.value) apiKey.value = storedProviderKey
    if (storedIndexKey && !indexApiKey.value) indexApiKey.value = storedIndexKey
    if (storedEmail && !email.value) email.value = storedEmail
  }

  async function persistCredentials() {
    if (!isTauri()) return
    if (!rememberCredentials.value) {
      await clearAllStoredCredentials()
      return
    }
    if (provider.value === 'indextranslate') {
      await setStoredCredential('indextranslate', indexApiKey.value)
    } else if (provider.value === 'mymemory') {
      await setStoredCredential('mymemory-email', email.value)
    } else {
      await setStoredCredential(providerCredentialKey(provider.value), apiKey.value)
    }
  }

  watch([provider, ocrEndpoint, ocrDetector, ocrInpainter, ocrExecutionProvider, endpoint, model, indexEndpoint, indexModel, jsonMode, secretId, region, rememberCredentials, autoTranslate, prefetchNext, defaultTypesetFont], () => {
    try {
      localStorage.setItem('mangareader.translationSettings', JSON.stringify({
        provider: provider.value, ocrEndpoint: ocrEndpoint.value, ocrDetector: ocrDetector.value, ocrInpainter: ocrInpainter.value, ocrExecutionProvider: ocrExecutionProvider.value,
        endpoint: endpoint.value, model: model.value, indexEndpoint: indexEndpoint.value, indexModel: indexModel.value, jsonMode: jsonMode.value,
        secretId: secretId.value, region: region.value, rememberCredentials: rememberCredentials.value, autoTranslate: autoTranslate.value,
        prefetchNext: prefetchNext.value, defaultTypesetFont: defaultTypesetFont.value,
      }))
    } catch { /* still usable for this session */ }
  })
  return {
    provider, ocrEndpoint, ocrDetector, ocrInpainter, ocrExecutionProvider, endpoint, model, indexEndpoint, indexModel, jsonMode,
    apiKey, indexApiKey, secretId, region, email, rememberCredentials, autoTranslate, prefetchNext, defaultTypesetFont, ready,
    loadStoredCredentials, persistCredentials,
  }
})
