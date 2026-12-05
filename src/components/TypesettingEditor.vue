<script setup lang="ts">
import { ref, watch } from 'vue'
import type { TranslationBlock, TranslationRect, TypesettingEdit } from '../types/translation'
const props=defineProps<{block:TranslationBlock;edit?:TypesettingEdit;busy:boolean}>()
const emit=defineEmits<{(e:'save',value:Partial<TypesettingEdit>|null):void}>()
const text=ref(''),manual=ref(false),autoSize=ref(true),size=ref(20),skip=ref(false),direction=ref<'auto'|'h'|'v'>('auto'),error=ref('')
const erase=ref<TranslationRect>({x:0,y:0,width:1,height:1}),layout=ref<TranslationRect>({...erase.value})
const fields=[{key:'x',label:'左侧'},{key:'y',label:'顶部'},{key:'width',label:'宽度'},{key:'height',label:'高度'}] as const
const asPercent=(rect:TranslationRect)=>Object.fromEntries(Object.entries(rect).map(([key,value])=>[key,Math.round(value*10000)/100])) as unknown as TranslationRect
watch(()=>[props.block,props.edit],()=>{
  text.value=props.edit?.translation??props.block.translation;manual.value=!!props.edit?.eraseRect;autoSize.value=!props.edit?.fontSize;size.value=(props.edit?.fontSize||.02)*1000;skip.value=!!props.edit?.skip;direction.value=props.edit?.direction||'auto'
  erase.value=asPercent(props.edit?.eraseRect||props.block.rect);layout.value=asPercent(props.edit?.layoutRect||props.block.typesetting?.layoutRect||props.block.rect)
},{immediate:true,deep:true})
function save(){
  error.value=''
  const rect=(value:TranslationRect)=>({x:value.x/100,y:value.y/100,width:value.width/100,height:value.height/100})
  const valid=(value:TranslationRect)=>Object.values(value).every(Number.isFinite)&&value.x>=0&&value.y>=0&&value.width>0&&value.height>0&&value.x+value.width<=100.01&&value.y+value.height<=100.01
  if(!valid(layout.value)||(manual.value&&!valid(erase.value))){error.value='区域需位于页面内，宽度和高度必须大于零。';return}
  if(!autoSize.value&&(!Number.isFinite(size.value)||size.value<8||size.value>80)){error.value='字号需在 8–80 之间。';return}
  emit('save',{translation:text.value,eraseRect:manual.value?rect(erase.value):undefined,layoutRect:rect(layout.value),fontSize:autoSize.value?undefined:size.value/1000,skip:skip.value,direction:direction.value==='auto'?undefined:direction.value})
}
</script>
<template>
  <details class="mt-3 border-t border-[color:var(--line)] pt-2">
    <summary class="cursor-pointer text-sm font-semibold">调整嵌字</summary>
    <p class="translation-muted mt-2">{{block.typesetting?.safe?'已找到可替换气泡。':block.typesetting?.reason||'缺少气泡边界，可补做本地识别。'}}</p>
    <form class="mt-3 space-y-3" @submit.prevent="save">
      <label class="block text-sm">嵌字译文<textarea v-model="text" class="translation-input mt-1" rows="3" maxlength="6000" :disabled="busy"/></label>
      <label class="translation-row text-sm"><input v-model="skip" type="checkbox" :disabled="busy"/>保留此区域原文</label>
      <label class="block text-sm">排版方向<select v-model="direction" class="translation-input mt-1" :disabled="busy||skip"><option value="auto">自动</option><option value="h">横排</option><option value="v">竖排</option></select></label>
      <fieldset :disabled="busy||skip"><legend class="text-sm mb-2">排版区域（页面百分比）</legend><div class="grid grid-cols-2 gap-2"><label v-for="field in fields" :key="field.key" class="text-sm">{{field.label}}<input v-model.number="layout[field.key]" type="number" min="0" max="100" step="0.1" class="translation-input mt-1" required/></label></div></fieldset>
      <label class="translation-row text-sm"><input v-model="manual" type="checkbox" :disabled="busy||skip"/>手动指定白色擦除区域</label>
      <fieldset v-if="manual" :disabled="busy||skip"><legend class="translation-muted mb-2">请先确认区域内没有边框或画面，指定范围将覆盖为白色。</legend><div class="grid grid-cols-2 gap-2"><label v-for="field in fields" :key="field.key" class="text-sm">擦除{{field.label}}<input v-model.number="erase[field.key]" type="number" min="0" max="100" step="0.1" class="translation-input mt-1" required/></label></div></fieldset>
      <label class="translation-row text-sm"><input v-model="autoSize" type="checkbox" :disabled="busy||skip"/>自动适配字号</label>
      <label v-if="!autoSize" class="block text-sm">字号<input v-model.number="size" type="number" min="8" max="80" step="1" class="translation-input mt-1" :disabled="busy||skip"/><span class="translation-muted">文字大小随页面缩放。</span></label>
      <p v-if="error" class="translation-error" role="alert">{{error}}</p>
      <div class="translation-row flex-wrap"><button class="comic-btn" type="submit" :disabled="busy">保存调整</button><button class="comic-btn" type="button" :disabled="busy" @click="emit('save',null)">恢复自动设置</button></div>
    </form>
  </details>
</template>
