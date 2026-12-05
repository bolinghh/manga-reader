<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { translationProviders, useTranslationSettings, providerCredentialKey } from '../stores/translation'
import { getStoredCredential } from '../services/credentials'
import { checkLocalOCR, manageOptionalPack, prepareLocalOCR, translateBlocks } from '../services/translation'
import { isTauri } from '@tauri-apps/api/core'
import { validateTranslationConfig } from '../services/translationProviders'
import type { OptionalPackStatus, TranslationConfig } from '../types/translation'
import { useOverlayFocus } from '../composables/useOverlayFocus'
import Icon from './Icon.vue'
const props = withDefaults(defineProps<{ modelValue: boolean; sourceLanguage?: string }>(), { sourceLanguage: 'ja' })
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()
const settings = useTranslationSettings()
const open = ref(props.modelValue), dialog = ref<HTMLElement>()
const endpoint = ref(''), model = ref(''), apiKey = ref(''), indexEndpoint = ref(''), indexModel = ref(''), indexApiKey = ref(''), jsonMode = ref(true), error = ref('')
const provider = ref<TranslationConfig['provider']>('mymemory'), ocrEndpoint = ref(''), secretId = ref(''), region = ref('ap-guangzhou'), email = ref(''), rememberCredentials = ref(false)
const checking = ref(false), ocrStatus = ref('')
const optionalPacks = ref<Record<string, OptionalPackStatus>>({}), packBusy = ref<Record<string, boolean>>({}), packError = ref('')
const enableCtd = ref(true), enableLama = ref(true)
const executionProvider = ref<'auto' | 'gpu' | 'cpu'>('auto')
const gpuHint = ref('')
let packController: AbortController | null = null
const packList = computed(() => [
  optionalPacks.value.ctd || { id: 'ctd' as const, name: '漫画文字检测器 (CTD)', description: '提升竖排、手写体、拟声词及无边框文字的检测召回率，并提供像素级文字掩码。', bytes: 94_669_756, installed: false, state: 'not_installed' as const, stage: '未检测（约 90 MB）', downloadedBytes: 0, totalBytes: 94_669_756 },
  optionalPacks.value.lama || { id: 'lama' as const, name: '复杂背景修复模型 (LaMa)', description: '仅对复杂网点或画面背景文字区域进行局部 AI 去字修复（512×512 CPU 推理）。', bytes: 208_044_816, installed: false, state: 'not_installed' as const, stage: '未检测（约 198 MB）', downloadedBytes: 0, totalBytes: 208_044_816 },
])
const native = isTauri(), preparing = ref(false), testing = ref(false), testStatus = ref('')
const modelNames: Record<string, string> = { auto: 'japan', ja: 'japan', en: 'en', ko: 'korean', 'zh-Hans': 'ch', 'zh-Hant': 'chinese_cht', fr: 'latin', es: 'latin', de: 'latin' }
let testController: AbortController | null = null
const selected = computed(() => translationProviders.find((item) => item.value === provider.value)!)
let checkController: AbortController | null = null
const overlay = useOverlayFocus(open, dialog)
watch(() => props.modelValue, (value) => {
  open.value = value
  if (value) { provider.value = settings.provider; ocrEndpoint.value = settings.ocrEndpoint; endpoint.value = settings.endpoint; model.value = settings.model; apiKey.value = settings.apiKey; indexEndpoint.value = settings.indexEndpoint; indexModel.value = settings.indexModel; indexApiKey.value = settings.indexApiKey; jsonMode.value = settings.jsonMode; secretId.value = settings.secretId; region.value = settings.region; email.value = settings.email; rememberCredentials.value = settings.rememberCredentials; enableCtd.value = settings.ocrDetector !== 'rapidocr'; enableLama.value = settings.ocrInpainter !== 'telea'; executionProvider.value = settings.ocrExecutionProvider; error.value = ''; ocrStatus.value = ''; testStatus.value = ''; packError.value = ''; packBusy.value = {} }
}, { immediate: true })
function close() { checkController?.abort(); testController?.abort(); packController?.abort(); checkController = null; packController = null; preparing.value = false; checking.value = false; testing.value = false; packBusy.value = {}; emit('update:modelValue', false) }
async function changeProvider(event: Event) {
  const next = (event.target as HTMLSelectElement).value as TranslationConfig['provider']
  provider.value = next; apiKey.value = ''; error.value = ''; testStatus.value = ''
  if (native && rememberCredentials.value) {
    if (next === 'indextranslate' && !indexApiKey.value) indexApiKey.value = await getStoredCredential('indextranslate')
    else if (next === 'mymemory' && !email.value) email.value = await getStoredCredential('mymemory-email')
    else if (next !== 'indextranslate' && next !== 'mymemory') apiKey.value = await getStoredCredential(providerCredentialKey(next))
  }
}
async function checkOCR() {
  checkController?.abort()
  const control = new AbortController(); checkController = control
  checking.value = true; ocrStatus.value = native ? '正在启动并检测内置 OCR…' : '正在连接本机 OCR…'
  const timeout = window.setTimeout(() => control.abort(), 45_000)
  try {
    const health = await checkLocalOCR(ocrEndpoint.value, control.signal)
    if (health.optionalPacks) optionalPacks.value = health.optionalPacks
    if (health.gpuAvailable && health.gpuProvider) gpuHint.value = `已检测到 GPU 加速：${health.gpuProvider}`
    else if (health.availableProviders) gpuHint.value = '当前仅 CPU 推理；Windows 可运行 ocr/setup-directml.cmd 启用 DirectML GPU 加速'
    const state = health.models?.[modelNames[props.sourceLanguage]]
    if (open.value && checkController === control) ocrStatus.value = `本地 OCR 已连接。${state?.stage || '可点击准备所选语言模型。'}`
  } catch (cause) { if (open.value && checkController === control) ocrStatus.value = native ? `OCR 未就绪：${cause instanceof Error ? cause.message : String(cause)}。可重试启动。` : '未连接到本机 OCR。浏览器模式请先运行 ocr/start-ocr.cmd；开发环境首次使用需运行 setup-ocr.cmd。' }
  finally { window.clearTimeout(timeout); if (checkController === control) checking.value = false }
}
function draftConfig(): TranslationConfig { return { provider: provider.value, ocrEndpoint: ocrEndpoint.value, ocrDetector: enableCtd.value ? 'auto' : 'rapidocr', ocrInpainter: enableLama.value ? 'auto' : 'telea', ocrExecutionProvider: executionProvider.value, endpoint: provider.value === 'indextranslate' ? indexEndpoint.value : endpoint.value, model: provider.value === 'indextranslate' ? indexModel.value : model.value, apiKey: provider.value === 'indextranslate' ? indexApiKey.value : apiKey.value, secretId: secretId.value, region: region.value, email: email.value, jsonMode: jsonMode.value, sourceLanguage: props.sourceLanguage === 'auto' ? 'ja' : props.sourceLanguage, targetLanguage: 'zh-Hans', readingDirection: 'rtl' } }
async function onOptionalToggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open || Object.keys(optionalPacks.value).length) return
  const control = new AbortController()
  packController?.abort(); packController = control; packError.value = ''
  try {
    const health = await checkLocalOCR(ocrEndpoint.value, control.signal)
    if (health.optionalPacks && !control.signal.aborted) optionalPacks.value = health.optionalPacks
  } catch {
    if (!control.signal.aborted) packError.value = '请先连接或启动本地 OCR，再管理可选增强模型。'
  }
}
async function downloadOptional(pack: 'ctd' | 'lama') {
  packController?.abort()
  const control = new AbortController(); packController = control
  packError.value = ''; packBusy.value = { ...packBusy.value, [pack]: true }
  try {
    const health = await checkLocalOCR(ocrEndpoint.value, control.signal)
    if (health.optionalPacks) optionalPacks.value = health.optionalPacks
    if (health.gpuAvailable && health.gpuProvider) gpuHint.value = `已检测到 GPU 加速：${health.gpuProvider}`
    else if (health.availableProviders) gpuHint.value = '当前仅 CPU 推理；Windows 可运行 ocr/setup-directml.cmd 启用 DirectML GPU 加速'
    if (!health.optionalEnhancements) throw new Error('请重启更新后的 OCR 服务后再下载可选模型。')
    await manageOptionalPack(ocrEndpoint.value, pack, 'download', control.signal)
    for (let attempt = 0; attempt < 600; attempt++) {
      if (control.signal.aborted) return
      const current = await checkLocalOCR(ocrEndpoint.value, control.signal)
      if (control.signal.aborted) return
      if (current.optionalPacks) optionalPacks.value = current.optionalPacks
      const status = current.optionalPacks?.[pack]
      if (status?.state === 'ready' || status?.installed) return
      if (status?.state === 'error') throw new Error(status.stage || '下载失败，请检查网络后重试。')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    packError.value = '模型仍在下载，可稍后点击“检测 OCR”查看进度。'
  } catch (cause) {
    if (!control.signal.aborted) packError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (packController === control) packBusy.value = { ...packBusy.value, [pack]: false }
  }
}
async function deleteOptional(pack: 'ctd' | 'lama') {
  packController?.abort()
  const control = new AbortController(); packController = control
  packError.value = ''; packBusy.value = { ...packBusy.value, [pack]: true }
  try {
    await manageOptionalPack(ocrEndpoint.value, pack, 'delete', control.signal)
    const health = await checkLocalOCR(ocrEndpoint.value, control.signal)
    if (health.optionalPacks && !control.signal.aborted) optionalPacks.value = health.optionalPacks
  } catch (cause) {
    if (!control.signal.aborted) packError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (packController === control) packBusy.value = { ...packBusy.value, [pack]: false }
  }
}
async function startOCR() {
  await checkOCR()
}
async function prepareModel() {
  const control = new AbortController(); checkController?.abort(); checkController = control
  preparing.value = true; ocrStatus.value = '正在准备所选语言模型…'
  try {
    const health = await checkLocalOCR(ocrEndpoint.value, control.signal)
    if (!health.modelPreparation) throw new Error('请重启更新后的 OCR 服务，再准备模型。')
    await prepareLocalOCR(ocrEndpoint.value, props.sourceLanguage, control.signal)
    for (let attempt = 0; attempt < 600; attempt++) {
      if (control.signal.aborted) return
      const status = (await checkLocalOCR(ocrEndpoint.value, control.signal)).models?.[modelNames[props.sourceLanguage]]
      if (control.signal.aborted) return
      ocrStatus.value = status?.stage || '等待模型准备…'
      if (status?.state === 'ready') { ocrStatus.value = '所选语言模型已就绪。'; return }
      if (status?.state === 'error') throw new Error(status.stage)
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    ocrStatus.value = '模型仍在准备，可稍后再次检测。'
  } catch (cause) { if (!control.signal.aborted) ocrStatus.value = cause instanceof Error ? cause.message : String(cause) }
  finally { if (checkController === control) preparing.value = false }
}
async function testTranslation() {
  testController?.abort(); const control = new AbortController(); testController = control
  testing.value = true; testStatus.value = ''
  try {
    const config = { ...draftConfig(), sourceLanguage: 'ja' }
    validateTranslationConfig(config)
    const translated = await translateBlocks([{ id: 'test', source: 'こんにちは', translation: '', uncertain: false, rect: { x: 0, y: 0, width: 1, height: 1 } }], config, control.signal)
    if (!control.signal.aborted) testStatus.value = `文字翻译已连接：${translated[0]!.translation}`
  } catch (cause) { if (!control.signal.aborted) testStatus.value = cause instanceof Error ? cause.message : String(cause) }
  finally { if (testController === control) testing.value = false }
}
onBeforeUnmount(() => { checkController?.abort(); testController?.abort(); packController?.abort() })
async function save() {
  try {
    validateTranslationConfig(draftConfig())
    settings.provider = provider.value; settings.ocrEndpoint = ocrEndpoint.value.trim(); settings.ocrDetector = enableCtd.value ? 'auto' : 'rapidocr'; settings.ocrInpainter = enableLama.value ? 'auto' : 'telea'; settings.ocrExecutionProvider = executionProvider.value; settings.secretId = secretId.value.trim(); settings.region = region.value.trim(); settings.email = email.value.trim()
    settings.endpoint = endpoint.value.trim(); settings.model = model.value.trim(); settings.apiKey = apiKey.value.trim(); settings.indexEndpoint = indexEndpoint.value.trim(); settings.indexModel = indexModel.value.trim(); settings.indexApiKey = indexApiKey.value.trim(); settings.jsonMode = jsonMode.value; settings.rememberCredentials = rememberCredentials.value
    try { await settings.persistCredentials() } catch (cause) { error.value = cause instanceof Error ? cause.message : '无法保存系统凭据。'; return }
    close()
  } catch (cause) { error.value = (cause as Error).message }
}
</script>
<template>
  <Transition name="view">
    <div v-if="modelValue" class="translation-settings-scrim" @click.self="close" @keydown.esc.stop.prevent="close" @keydown="overlay.trap($event)" @wheel.stop @pointerdown.stop>
      <section ref="dialog" role="dialog" aria-modal="true" aria-labelledby="translation-settings-title" class="translation-settings-card card">
        <header class="translation-row justify-between">
          <div><h2 id="translation-settings-title" class="mt-1 text-xl">翻译服务设置</h2></div>
          <button type="button" class="icon-button" aria-label="关闭翻译服务设置" @click="close"><Icon name="x" /></button>
        </header>
        <p class="translation-muted mt-3">漫画图片由本机 OCR 识别，仅识别文字会发送到你选择的翻译服务。无需图片模型。</p>
        <form class="translation-settings-form" @submit.prevent="save">
          <label for="translation-ocr">本地 OCR 地址</label>
          <input id="translation-ocr" v-model="ocrEndpoint" type="url" class="translation-input" placeholder="http://127.0.0.1:8876" autocomplete="off" required />
          <div class="translation-row flex-wrap"><button type="button" class="comic-btn" :disabled="checking || preparing" @click="checkOCR">{{ checking ? '检测中…' : '检测 OCR' }}</button><button v-if="native" type="button" class="comic-btn" :disabled="checking || preparing" @click="startOCR">启动 OCR</button><button type="button" class="comic-btn" :disabled="checking || preparing" @click="prepareModel">{{ preparing ? '模型准备中…' : '准备所选语言模型' }}</button></div>
          <p class="translation-muted">{{ native ? '桌面版已内置 OCR，首次识别时自动启动。日语、英语和简体中文模型无需下载；其他语言首次使用时联网准备。' : '浏览器模式需启动独立的本机 OCR 服务。' }}自动模式使用日语模型；OCR 离线可用，文字翻译仍取决于所选服务。</p>
          <p v-if="ocrStatus" class="translation-muted" role="status">{{ ocrStatus }}</p>
          <p v-if="gpuHint" class="translation-muted text-xs" role="status">{{ gpuHint }}</p>
          <label for="translation-ocr-device">OCR 推理设备</label>
          <select id="translation-ocr-device" v-model="executionProvider" class="translation-input">
            <option value="auto">自动（优先 GPU / DirectML，不可用时回退 CPU）</option>
            <option value="gpu">优先 GPU 加速</option>
            <option value="cpu">仅 CPU</option>
          </select>
          <details class="translation-original" @toggle="onOptionalToggle">
            <summary>可选增强模型（按需下载）</summary>
            <p class="translation-muted mt-2">默认安装包不含下列模型；按需下载后可在本机 CPU 上增强复杂漫画检测与去字嵌字，随时可删除。</p>
            <div v-for="pack in packList" :key="pack.id" class="mt-3 pt-2 border-t border-[color:var(--line)]">
              <div class="translation-row justify-between flex-wrap">
                <strong class="text-sm">{{ pack.name }}</strong>
                <span class="translation-muted text-xs">{{ pack.stage }}</span>
              </div>
              <p class="translation-muted mt-1">{{ pack.description }}</p>
              <div class="translation-row flex-wrap mt-2">
                <button v-if="!pack.installed" type="button" class="comic-btn" :disabled="packBusy[pack.id] || pack.state === 'downloading'" @click="downloadOptional(pack.id)">{{ pack.state === 'downloading' ? '下载中…' : `下载（${Math.round(pack.bytes / (1024 * 1024))} MB）` }}</button>
                <button v-else type="button" class="comic-btn" :disabled="packBusy[pack.id]" @click="deleteOptional(pack.id)">删除模型</button>
                <label v-if="pack.id === 'ctd'" class="translation-row text-sm"><input v-model="enableCtd" type="checkbox" />启用 CTD 检测（已下载时）</label>
                <label v-else class="translation-row text-sm"><input v-model="enableLama" type="checkbox" />启用 LaMa 修复（已下载时）</label>
              </div>
            </div>
            <p v-if="packError" role="alert" class="translation-error mt-2">{{ packError }}</p>
          </details>
          <label for="translation-provider">文字翻译服务</label>
          <select id="translation-provider" :value="provider" class="translation-input" @change="changeProvider"><option v-for="item in translationProviders" :key="item.value" :value="item.value">{{ item.label }}</option></select>
          <p class="translation-muted">{{ selected.hint }} <a v-if="selected.url" :href="selected.url" class="translation-link" target="_blank" rel="noopener noreferrer">查看官方说明</a></p>
          <template v-if="provider === 'compatible' || provider === 'libretranslate'">
            <label for="translation-endpoint">服务地址</label>
            <input id="translation-endpoint" v-model="endpoint" type="url" class="translation-input" :placeholder="provider === 'compatible' ? 'https://服务域名/v1' : 'http://127.0.0.1:5000'" autocomplete="off" required />
          </template>
          <template v-if="provider === 'compatible'">
            <label for="translation-model">文字模型名称</label><input id="translation-model" v-model="model" class="translation-input" placeholder="填写服务商提供的文字模型名称" autocomplete="off" required />
          </template>
          <template v-if="provider === 'indextranslate'">
            <label for="translation-index-endpoint">Index-Translate 服务地址</label>
            <input id="translation-index-endpoint" v-model="indexEndpoint" type="url" class="translation-input" placeholder="https://index-translate.bilibili.com/v1" autocomplete="off" required />
            <label for="translation-index-model">Index-Translate 模型名称</label>
            <input id="translation-index-model" v-model="indexModel" class="translation-input" placeholder="Index-Translate-35B-A3B" autocomplete="off" required />
            <p class="translation-muted">默认连接官方免费接口，无需密钥；本地部署可填写本机服务地址及对应模型名称。</p>
            <label for="translation-index-key">API 密钥 <span class="translation-muted">（服务无需认证时可留空）</span></label>
            <input id="translation-index-key" v-model="indexApiKey" type="password" class="translation-input" :placeholder="native && rememberCredentials ? '保存在本机系统凭据管理器' : '仅保留在本次会话'" autocomplete="off" spellcheck="false" />
            <p class="translation-muted">{{ native && rememberCredentials ? '密钥将加密保存在本机系统凭据管理器中，重启后自动加载。' : '密钥仅保留在本次会话，重新启动后需再次填写。' }}</p>
          </template>
          <template v-if="provider === 'tencent'">
            <label for="translation-secret-id">SecretId</label><input id="translation-secret-id" v-model="secretId" class="translation-input" autocomplete="off" required />
            <label for="translation-region">地域</label><input id="translation-region" v-model="region" class="translation-input" placeholder="ap-guangzhou" autocomplete="off" required />
          </template>
          <template v-if="provider !== 'mymemory' && provider !== 'indextranslate'">
            <label for="translation-key">{{ provider === 'tencent' ? 'SecretKey' : 'API 密钥' }} <span v-if="provider === 'compatible' || provider === 'libretranslate'" class="translation-muted">（服务无需认证时可留空）</span></label>
            <input id="translation-key" v-model="apiKey" type="password" class="translation-input" :placeholder="native && rememberCredentials ? '保存在本机系统凭据管理器' : '仅保留在本次会话'" autocomplete="off" spellcheck="false" :required="provider === 'deepl' || provider === 'tencent'" />
            <p class="translation-muted">密钥仅保留在本次会话，重新启动后需再次填写。</p>
          </template>
          <details v-if="provider === 'mymemory'" class="translation-original"><summary>可选：提高每日额度</summary><label for="translation-email" class="translation-muted">联系邮箱</label><input id="translation-email" v-model="email" type="email" class="translation-input mt-2" autocomplete="off" /><p class="translation-muted mt-2">填写后会将邮箱发送给 MyMemory，用于联系及提高额度；可留空。</p></details>
          <label v-if="native" class="translation-row text-sm mt-1">
            <input v-model="rememberCredentials" type="checkbox" />
            <span>在本机系统凭据管理器中安全记住密钥（重启后无需重填）</span>
          </label>
          <details v-if="provider === 'compatible'" class="translation-original">
            <summary>兼容性选项</summary>
            <label class="translation-row mt-2"><input v-model="jsonMode" type="checkbox" />请求 JSON 模式</label>
            <p class="translation-muted mt-2">如果服务提示不支持输出格式，可以关闭后重试。</p>
          </details>
          <p v-if="error" role="alert" class="translation-error">{{ error }}</p>
          <div class="translation-row"><button type="button" class="comic-btn" :disabled="testing" @click="testTranslation">{{ testing ? '测试中…' : '测试文字翻译' }}</button><span class="translation-muted">使用一句日语问候验证接口。</span></div>
          <p v-if="testStatus" class="translation-muted break-words" role="status">{{ testStatus }}</p>
          <div class="translation-row justify-end mt-3"><button type="button" class="comic-btn" @click="close">取消</button><button type="submit" class="comic-btn comic-btn--accent">保存设置</button></div>
        </form>
      </section>
    </div>
  </Transition>
</template>
