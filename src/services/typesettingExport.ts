import { invoke, isTauri } from '@tauri-apps/api/core'
import { save } from '@tauri-apps/plugin-dialog'
import type { Comic, ReaderFile } from '../types'
import type { TranslationConfig, TranslationRecord, TypesettingEdit } from '../types/translation'
import { backgroundPageSource } from './backgroundPageSource'
import { pageTranslationKey } from './translationTask'
import { getEffectiveGlossary, getTranslationCache, getTypesettingEdits, glossaryFingerprint, saveTranslationCache } from './translationCache'
import { recognizeTranslation } from './translation'
import { mergeTypesettingGeometry } from './typesettingGeometry'
import { loadDialogueFont, planTypesetting, renderTypesetting } from './typesettingRenderer'
import { encodeTranslationFrame, throwIfAborted } from '../utils/translationImage'
import { ZipStream } from './zipStream'
import { confirmDialog } from '../composables/useDialog'
const MAX_MEMORY=192*1024*1024
interface Issue { page:number; blockId?:string; reason:string }
interface Page {record?:TranslationRecord;edits:Record<string,TypesettingEdit>;canvas?:HTMLCanvasElement}
function canvasPNG(canvas:HTMLCanvasElement){return new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('页面编码失败，请缩小页面后重试。')),'image/png'))}
function download(blob:Blob,name:string){const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=name;document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
async function destination(comic:Comic,files:ReaderFile[],kind:'png'|'cbz',name:string,signal:AbortSignal){
  if(isTauri()){
    const target=await save({defaultPath:name,filters:[{name:kind.toUpperCase(),extensions:[kind]}]});if(!target)return null
    throwIfAborted(signal)
    const source=files.find(file=>file.kind==='native-resource')
    const token=await invoke<string>('start_typesetting_export',{destination:target,kind,sourceToken:source?.kind==='native-resource'?source.sourceToken:null})
    return {add:async(entry:string,data:Uint8Array)=>{throwIfAborted(signal);await invoke('write_typesetting_export',data,{headers:{'x-export-token':token,'x-entry-name':entry}})},finish:(report?:string)=>invoke<void>('finish_typesetting_export',{token,report:report??null}),abort:()=>invoke<void>('cancel_typesetting_export',{token})}
  }
  const picker=(window as any).showSaveFilePicker
  let writable:any=null
  const originals=[...(comic.source.fileHandles||[]),...files.filter(file=>file.kind==='fsa-handle').map(file=>file.kind==='fsa-handle'?file.handle:null)].filter(Boolean)
  // Input/File uploads expose no source handle: download rather than risk overwriting an unidentified original.
  if(picker&&originals.length){
    const handle=await picker({suggestedName:name,types:[{description:kind.toUpperCase(),accept:{[kind==='png'?'image/png':'application/zip']:[`.${kind}`]}}]})
    if(!handle.name?.toLowerCase().endsWith(`.${kind}`))throw new Error(`请选择 .${kind} 文件作为导出位置。`)
    for(const original of originals)if(await handle.isSameEntry(original))throw new Error('请另选导出文件，不能覆盖原漫画。')
    writable=await handle.createWritable()
  }
  const chunks:ArrayBuffer[]=[],write=async(bytes:Uint8Array)=>{
    throwIfAborted(signal)
    if(writable)await writable.write(bytes)
    else {const size=chunks.reduce((sum,chunk)=>sum+chunk.byteLength,0);if(size+bytes.length>MAX_MEMORY)throw new Error('浏览器无法流式保存，导出已超过 192MB，请使用桌面版。');chunks.push(bytes.slice().buffer)}
  }
  const zip=kind==='cbz'?new ZipStream(write):null
  return {add:async(entry:string,data:Uint8Array)=>zip?zip.add(entry,data):write(data),finish:async(report?:string)=>{throwIfAborted(signal);await zip?.finish();if(writable)await writable.close();else download(new Blob(chunks,{type:kind==='png'?'image/png':'application/zip'}),name);if(report)download(new Blob([report],{type:'application/json'}),`${name}.unprocessed.json`)},abort:async()=>{chunks.length=0;if(writable)await writable.abort()}}
}
/** Owns an independent source session. No translation-provider calls are made by export. */
export async function exportTypesetComic(comic:Comic,files:ReaderFile[],config:TranslationConfig,kind:'png'|'cbz',pageIndex:number,signal:AbortSignal,status:(value:string)=>void,defaultFontFamily='default'){
  const source=backgroundPageSource(comic,files),indices=kind==='png'?[pageIndex]:Array.from({length:comic.totalPages||files.length},(_,i)=>i)
  const pages=new Map<number,Page>(),issues:Issue[]=[],retainCanvas=kind==='png'||indices.length<=4
  const releaseCached=()=>{for(const p of pages.values())if(p.canvas){p.canvas.width=0;p.canvas.height=0;p.canvas=undefined}}
  const glossaryHash=glossaryFingerprint(await getEffectiveGlossary(comic).catch(()=>[]))
  let sink:Awaited<ReturnType<typeof destination>>=null
  try{
    await loadDialogueFont();throwIfAborted(signal)
    for(const index of indices){
      status(`检查嵌字：第 ${index+1} / ${comic.totalPages||files.length} 页`)
      let record=await getTranslationCache(pageTranslationKey(comic,index,config,glossaryHash));throwIfAborted(signal)
      const saved=record?await getTypesettingEdits(record.key):[]
      const edits=Object.fromEntries(saved.filter(edit=>record?.blocks.some(block=>block.id===edit.blockId&&block.source===edit.source)).map(edit=>[edit.blockId,edit]))
      if(!record){issues.push({page:index+1,reason:'尚无此语言和服务对应的译文'});pages.set(index,{edits});continue}
      const canvas=await source.render(index,signal)
      try{
        if(record.blocks.some(block=>!block.typesetting)){
          try {const fresh=await recognizeTranslation(encodeTranslationFrame(canvas,canvas.width,canvas.height),config,signal);record={...record,blocks:mergeTypesettingGeometry(record.blocks,fresh),updatedAt:Date.now()};await saveTranslationCache(record)}
          catch(cause){throwIfAborted(signal);record={...record,blocks:record.blocks.map(block=>block.typesetting?block:{...block,typesetting:{safe:false,reason:'本地气泡边界未能准备，请补充识别或手动调整'}})}}
        }
        const planned=planTypesetting(canvas.getContext('2d')!,canvas.width,canvas.height,record.blocks,edits,{targetLanguage:config.targetLanguage,defaultFontFamily})
        issues.push(...planned.issues.map(issue=>({page:index+1,...issue})))
        if(!record.complete)issues.push({page:index+1,reason:'本页翻译尚未完成'})
        pages.set(index,{record,edits,canvas:retainCanvas?canvas:undefined})
      }finally{if(!retainCanvas||pages.get(index)?.canvas!==canvas){canvas.width=0;canvas.height=0}}
    }
    throwIfAborted(signal)
    const unprocessed=new Set(issues.map(issue=>issue.page)).size
    if(!await confirmDialog({title:'导出嵌字漫画',message:`共 ${indices.length} 页，${unprocessed} 页有未处理项（${issues.length} 项）。这些区域将保留原文，导出不会调用文字翻译服务。`,confirmText:'选择保存位置',signal})){status('已取消导出。');return}
    throwIfAborted(signal)
    const base=comic.title.replace(/[\\/:*?"<>|]/g,'_')||'漫画',name=kind==='png'?`${base}-${pageIndex+1}-译文.png`:`${base}-译文.cbz`
    sink=await destination(comic,files,kind,name,signal);if(!sink){status('已取消导出。');return}
    for(const index of indices){
      throwIfAborted(signal);status(`导出：第 ${index+1} / ${comic.totalPages||files.length} 页`)
      const page=pages.get(index)!
      const canvas=page.canvas??await source.render(index,signal)
      page.canvas=undefined
      try{
        if(page.record?.blocks.length){const result=await renderTypesetting(canvas.width,canvas.height,page.record.blocks,page.edits,{targetLanguage:config.targetLanguage,defaultFontFamily});try{throwIfAborted(signal);canvas.getContext('2d')!.drawImage(result.canvas,0,0)}finally{result.canvas.width=0;result.canvas.height=0}}
        const blob=await canvasPNG(canvas);if(blob.size>128*1024*1024)throw new Error('单页导出超过 128MB，请使用较小的原图。')
        await sink.add(`${String(index+1).padStart(5,'0')}.png`,new Uint8Array(await blob.arrayBuffer()))
      }finally{canvas.width=0;canvas.height=0}
    }
    const report={schemaVersion:1,title:comic.title,exportedAt:new Date().toISOString(),sourceLanguage:config.sourceLanguage,targetLanguage:config.targetLanguage,unprocessedPages:unprocessed,issues}
    if(kind==='cbz')await sink.add('unprocessed.json',new TextEncoder().encode(JSON.stringify(report,null,2)))
    throwIfAborted(signal);await sink.finish(kind==='png'?JSON.stringify(report,null,2):undefined);sink=null
    status(`已导出 ${indices.length} 页，${unprocessed} 页保留未处理区域。${kind==='cbz'?'清单包含在 CBZ 的 unprocessed.json 中。':'未处理清单另存为 PNG 同名 JSON。'}`)
    return report
  }catch(cause){await sink?.abort().catch(()=>{});throw cause}
  finally{releaseCached();await source.close()}
}
