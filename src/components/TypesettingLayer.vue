<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { TranslationBlock, TypesettingEdit } from '../types/translation'
import { renderTypesetting } from '../services/typesettingRenderer'
const props=defineProps<{blocks:TranslationBlock[];edits?:Record<string,TypesettingEdit>;targetLanguage?:string;width:number;height:number}>()
const container=ref<HTMLElement>(),error=ref('')
let generation=0
watch(()=>[props.blocks,props.edits,props.targetLanguage,props.width,props.height],async()=>{
  const current=++generation;error.value=''
  try{
    const scale=Math.min(1,1600/props.width,32760/props.height,Math.sqrt(12_000_000/(props.width*props.height))),result=await renderTypesetting(Math.max(1,Math.round(props.width*scale)),Math.max(1,Math.round(props.height*scale)),props.blocks,props.edits,{targetLanguage:props.targetLanguage})
    if(current!==generation){result.canvas.width=0;return}
    error.value=result.issues.length?`${result.issues.length} 处保留原文：${[...new Set(result.issues.map(issue=>issue.reason))].slice(0,2).join('；')}`:''
    result.canvas.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    const prior=container.value?.querySelector('canvas');container.value?.replaceChildren(result.canvas);if(prior)prior.width=0
  }catch(cause){if(current===generation)error.value=cause instanceof Error?cause.message:'嵌字加载失败'}
},{immediate:true,deep:true,flush:'post'})
onBeforeUnmount(()=>{generation++;const canvas=container.value?.querySelector('canvas');if(canvas)canvas.width=0})
</script>
<template><div ref="container" class="absolute inset-0 pointer-events-none"/><span v-if="error" class="absolute bottom-1 left-1 bg-white text-black text-xs p-1" role="status">{{error}}</span></template>
