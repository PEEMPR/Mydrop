# MyDrop

ส่งไฟล์และข้อความระหว่างเครื่องผ่าน WebRTC โดยใช้ Cloudflare ของเราเอง
- Worker + Durable Object ใช้แค่จับคู่เครื่อง (ส่ง SDP/ICE) ไม่มีไฟล์ผ่าน
- ไม่มี TURN relay: ถ้าต่อตรงกันไม่ได้ จะส่งไม่สำเร็จ (ไฟล์จะไม่ถูกส่งอ้อมผ่านเซิร์ฟเวอร์)

## Deploy
npm install
npx wrangler login
npx wrangler deploy

## ทดสอบในเครื่อง
npx wrangler dev
