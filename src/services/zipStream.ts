/** Stored ZIP writer: retains only its central directory, not the page byte arrays. */
export class ZipStream {
  private offset=0
  private directory:Uint8Array[]=[]
  private count=0
  private write:(bytes:Uint8Array)=>Promise<void>
  constructor(write:(bytes:Uint8Array)=>Promise<void>){this.write=write}
  async add(name:string,data:Uint8Array){
    if(this.count>=65535||this.offset+data.length+name.length+128>=0xffffffff)throw new Error('导出文件超过 ZIP 格式上限，请分批导出。')
    const encoded=new TextEncoder().encode(name),crc=crc32(data),header=new Uint8Array(30+encoded.length),view=new DataView(header.buffer)
    view.setUint32(0,0x04034b50,true);view.setUint16(4,20,true);view.setUint16(6,0x800,true);view.setUint32(14,crc,true);view.setUint32(18,data.length,true);view.setUint32(22,data.length,true);view.setUint16(26,encoded.length,true);header.set(encoded,30)
    const central=new Uint8Array(46+encoded.length),c=new DataView(central.buffer)
    c.setUint32(0,0x02014b50,true);c.setUint16(4,20,true);c.setUint16(6,20,true);c.setUint16(8,0x800,true);c.setUint32(16,crc,true);c.setUint32(20,data.length,true);c.setUint32(24,data.length,true);c.setUint16(28,encoded.length,true);c.setUint32(42,this.offset,true);central.set(encoded,46)
    await this.write(header);await this.write(data);this.offset+=header.length+data.length;this.directory.push(central);this.count++
  }
  async finish(){
    const start=this.offset
    for(const header of this.directory){await this.write(header);this.offset+=header.length}
    const end=new Uint8Array(22),v=new DataView(end.buffer);v.setUint32(0,0x06054b50,true);v.setUint16(8,this.count,true);v.setUint16(10,this.count,true);v.setUint32(12,this.offset-start,true);v.setUint32(16,start,true);await this.write(end);this.directory=[]
  }
}
const table=Uint32Array.from({length:256},(_,i)=>{let crc=i;for(let bit=0;bit<8;bit++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;return crc>>>0})
export function crc32(bytes:Uint8Array){let crc=0xffffffff;for(const byte of bytes)crc=table[(crc^byte)&255]!^(crc>>>8);return (crc^0xffffffff)>>>0}
