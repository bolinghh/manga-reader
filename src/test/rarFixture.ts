/** Small stored RAR4 fixture with real CRCs; no external archive utility is required. */
export function storedRar(files: { name: string; data: Uint8Array }[]): ArrayBuffer {
  function crc32(data: Uint8Array) {
    let crc = 0xffffffff
    for (const byte of data) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  function header(type: number, flags: number, body: Uint8Array) {
    const result = new Uint8Array(7 + body.length), view = new DataView(result.buffer)
    result[2] = type; view.setUint16(3, flags, true); view.setUint16(5, result.length, true)
    result.set(body, 7); view.setUint16(0, crc32(result.subarray(2)) & 0xffff, true)
    return result
  }
  const chunks: Uint8Array[] = [new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), header(0x73, 0, new Uint8Array(6))]
  for (const file of files) {
    const name = new TextEncoder().encode(file.name), body = new Uint8Array(25 + name.length), view = new DataView(body.buffer)
    view.setUint32(0, file.data.length, true); view.setUint32(4, file.data.length, true)
    body[8] = 2; view.setUint32(9, crc32(file.data), true)
    body[17] = 20; body[18] = 0x30; view.setUint16(19, name.length, true); view.setUint32(21, 0x20, true)
    body.set(name, 25); chunks.push(header(0x74, 0x8000, body), file.data)
  }
  chunks.push(header(0x7b, 0x4000, new Uint8Array(0)))
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result.buffer
}
