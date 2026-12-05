import { onBeforeUnmount, ref } from 'vue'
import type { Comic } from '../types'
import type { TranslationConfig } from '../types/translation'
import { useLibrary } from '../stores/library'
import { useTranslationSettings } from '../stores/translation'
import { exportTypesetComic } from '../services/typesettingExport'
export function useTypesettingExport(comic:()=>Comic,config:()=>TranslationConfig,page:()=>number){
  const lib=useLibrary(),settings=useTranslationSettings(),exporting=ref(false),exportStatus=ref('')
  let control:AbortController|null=null,disposed=false
  async function start(kind:'png'|'cbz'){
    if(exporting.value||disposed)return
    const current=new AbortController();control=current;exporting.value=true;exportStatus.value='正在读取漫画…'
    try{
      const files=await lib.resolveFiles(comic())
      await exportTypesetComic({...comic()},files,{...config()},kind,page(),current.signal,value=>{if(!disposed)exportStatus.value=value},settings.defaultTypesetFont)
    }catch(cause){if(!disposed)exportStatus.value=current.signal.aborted||cause instanceof DOMException&&cause.name==='AbortError'?'已取消导出。':cause instanceof Error?cause.message:String(cause)}
    finally{if(control===current){control=null;exporting.value=false}}
  }
  function cancel(){control?.abort()}
  onBeforeUnmount(()=>{disposed=true;cancel()})
  return {exporting,exportStatus,start,cancel}
}
