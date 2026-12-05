import { describe, it, expect } from 'vitest'
import { confirmDialog, useDialogState, resolveDialog } from './useDialog'
describe('export confirmation cancellation',()=>{
  it('closes its pending confirmation when export is cancelled',async()=>{
    const control=new AbortController(),pending=confirmDialog({message:'导出',signal:control.signal})
    expect(useDialogState().visible).toBe(true);control.abort()
    await expect(pending).resolves.toBe(false);expect(useDialogState().visible).toBe(false)
  })
  it('does not close a replacement dialog when an older export is cancelled',async()=>{
    const control=new AbortController(),old=confirmDialog({message:'导出',signal:control.signal})
    const next=confirmDialog('下一项');await expect(old).resolves.toBe(false);control.abort()
    expect(useDialogState().message).toBe('下一项');expect(useDialogState().visible).toBe(true)
    resolveDialog(true);await expect(next).resolves.toBe(true)
  })
})
