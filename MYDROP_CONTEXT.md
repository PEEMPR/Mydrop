# MyDrop — Project Context

เว็บส่งไฟล์และข้อความระหว่างเครื่องแบบ peer-to-peer (แนวเดียวกับ Dropple / Snapdrop) โฮสต์บน Cloudflare ของตัวเอง

## เป้าหมาย
- ส่งไฟล์และข้อความระหว่างมือถือกับคอม โดยไม่ต้องลงแอป
- **ไฟล์ห้ามผ่านเซิร์ฟเวอร์ของใคร** เซิร์ฟเวอร์ใช้แค่จับคู่เครื่อง (signaling)
- ใช้ Cloudflare แผนฟรีได้

## ที่อยู่โปรเจกต์
`C:\Users\65177\Desktop\MyI\Mydrop` (อยู่ใน git repo `MyI`)

## โครงสร้างไฟล์
```
Mydrop/
├─ public/index.html   หน้าเว็บทั้งหมด (HTML + CSS + JS ในไฟล์เดียว ไม่มี framework)
├─ src/worker.js       Cloudflare Worker + Durable Object "Room" (signaling)
├─ wrangler.toml       config: assets=./public, DO binding ROOM, migration new_sqlite_classes
├─ package.json        devDependency: wrangler ^4
└─ README.md
```

## สถาปัตยกรรม
1. เปิดเว็บ → เครื่องสุ่มรหัส 6 หลัก (`crypto.getRandomValues`) แล้วต่อ WebSocket ไปที่ `/ws?code=XXXXXX`
2. Worker ส่ง request ต่อให้ Durable Object ด้วย `idFromName(code)` → 1 รหัส = 1 ห้อง
3. ห้องรับได้สูงสุด 2 WebSocket เครื่องที่ 3 จะได้ `409 room full`
4. อีกเครื่องกรอกรหัสหรือเปิดลิงก์ `/?join=XXXXXX` → เข้าห้องเดียวกัน
5. DO ส่งข้อความต่อให้อีกฝั่งในห้องแบบตรง ๆ (ใช้ WebSocket Hibernation API: `state.acceptWebSocket`, `webSocketMessage`, `webSocketClose`) จำกัดขนาดข้อความไม่เกิน 64 KB
6. แลก SDP/ICE เสร็จ → เปิด WebRTC DataChannel (เข้ารหัส DTLS) → **ปิด WebSocket signaling ทันที**
7. ไฟล์และข้อความวิ่งผ่าน DataChannel ตรงระหว่างสองเครื่อง

### ICE
```js
{ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] }
```
**ตั้งใจไม่ใส่ TURN** ถ้าต่อตรงไม่ได้ (NAT แบบ symmetric, เน็ตมือถือหรือเน็ตบริษัทบางที่) ก็ให้ส่งไม่สำเร็จไปเลย ดีกว่าให้ไฟล์ไปวิ่งผ่าน relay

## Signaling protocol (JSON ผ่าน WebSocket)
| type | ส่งโดย | ความหมาย |
|---|---|---|
| `peer-joined` | DO → เครื่องที่อยู่ในห้องก่อน | มีอีกเครื่องเข้าห้องแล้ว ให้เครื่องนี้สร้าง offer (initiator) |
| `offer` / `answer` | client ↔ client | `{type, sdp}` |
| `ice` | client ↔ client | `{type, candidate}` |
| `peer-left` | DO → อีกฝั่ง | อีกเครื่องปิดการเชื่อมต่อ |

ฝั่ง client ใช้ promise chain ให้ประมวลผลข้อความ signaling ทีละอันตามลำดับ (กัน `addIceCandidate` ทำงานก่อน `setRemoteDescription`)

## DataChannel protocol
- `binaryType = "arraybuffer"`, `ordered: true`
- ข้อความ string เป็น JSON:
  - `{t:"text", text}` ข้อความ
  - `{t:"meta", name, size, mime}` เริ่มส่งไฟล์
  - `{t:"end"}` ส่งไฟล์จบ
- ระหว่าง `meta` กับ `end` จะส่งเป็น binary chunk ขนาด `min(64KB, pc.sctp.maxMessageSize || 16KB)`
- มี backpressure: ถ้า `bufferedAmount > 8MB` จะรอ `bufferedamountlow` (threshold 1MB) ก่อนส่งต่อ
- ส่งไฟล์ทีละไฟล์ตามคิว (`sendQueue` promise chain)
- ฝั่งรับเก็บ chunk ไว้ใน array → ประกอบเป็น `Blob` → สร้างลิงก์ดาวน์โหลด (`URL.createObjectURL`)
- แสดงชื่อไฟล์และข้อความด้วย `textContent` เท่านั้น (กัน XSS)

## สถานะการทดสอบ
- ✅ `wrangler dev` ในเครื่อง: เข้าห้องได้, ข้อความ relay ไปอีกฝั่งถูกต้อง, เครื่องที่ 3 ได้ 409
- ✅ syntax check ผ่านทั้ง worker และ client JS
- ❌ ยังไม่ได้ทดสอบส่งไฟล์จริงระหว่างเบราว์เซอร์สองเครื่อง
- ❌ ยังไม่ได้ deploy ขึ้น Cloudflare

## ข้อจำกัดที่รู้อยู่แล้ว / TODO
- ยังไม่มี QR code สำหรับจับคู่ (ตั้งใจไม่โหลด lib จาก CDN ภายนอก ถ้าจะทำควร bundle เองหรือเขียน QR encoder ในไฟล์)
- ยังไม่มีปุ่มกดรับหรือปฏิเสธไฟล์ ตอนนี้รับอัตโนมัติแล้วโชว์เป็นลิงก์ดาวน์โหลด
- ไฟล์ที่รับจะเก็บทั้งก้อนใน RAM → ไม่เหมาะกับไฟล์หลาย GB (ทางแก้: File System Access API / StreamSaver / OPFS)
- ยังไม่มีฟีเจอร์จำเครื่อง (pairing key)
- ไม่มีการยืนยันตัวตนอีกฝั่งนอกจากรหัส 6 หลัก (คนเดารหัสถูกตอนห้องว่างอยู่ก็เข้าได้) ทางเพิ่มความปลอดภัย: ให้ทั้งสองเครื่องโชว์ fingerprint หรือ SAS จาก DTLS ให้เทียบกันด้วยตา
- รหัสสุ่มฝั่ง client อาจชนกับห้องที่มีคนใช้อยู่ (โอกาสต่ำ ตอนนี้ยังไม่มีการ retry)
- ถ้าเชื่อมต่อหลุด เครื่องจะกลับเป็นโหมดรอและสุ่มรหัสใหม่

## Deploy
```bash
npm install
npx wrangler login
npx wrangler deploy
```
ทดสอบในเครื่อง: `npx wrangler dev` → http://localhost:8787

ถ้าจะ commit ควรใส่ `node_modules/` กับ `.wrangler/` ไว้ใน `.gitignore`
