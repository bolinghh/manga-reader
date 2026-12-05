import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({invoke:vi.fn()}))
vi.mock('@tauri-apps/api/core',()=>({isTauri:()=>true,invoke:mocks.invoke}))
import { ensureOCRRuntime } from './ocrRuntime'
beforeEach(()=>{mocks.invoke.mockReset()})
describe('OCR startup ownership',()=>{
  it('shares startup across recognition and model preparation on the same port',async()=>{
    let finish!:()=>void;mocks.invoke.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve}))
    const one=ensureOCRRuntime('http://127.0.0.1:8876/ocr',new AbortController().signal),two=ensureOCRRuntime('http://127.0.0.1:8876/models/prepare',new AbortController().signal)
    expect(mocks.invoke).toHaveBeenCalledOnce();finish();await Promise.all([one,two])
  })
  it('allows retry after startup failure',async()=>{
    mocks.invoke.mockRejectedValueOnce(new Error('port occupied')).mockResolvedValueOnce(undefined)
    await expect(ensureOCRRuntime('http://127.0.0.1:8876',new AbortController().signal)).rejects.toThrow('port occupied')
    await ensureOCRRuntime('http://127.0.0.1:8876',new AbortController().signal);expect(mocks.invoke).toHaveBeenCalledTimes(2)
  })
  it('cancels one wait without cancelling another reader startup',async()=>{
    let finish!:()=>void;mocks.invoke.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve}))
    const control=new AbortController(),one=ensureOCRRuntime('http://127.0.0.1:8876',control.signal),two=ensureOCRRuntime('http://127.0.0.1:8876',new AbortController().signal)
    control.abort();await expect(one).rejects.toMatchObject({name:'AbortError'});finish();await two
  })
})
