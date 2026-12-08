/** 构造一张“只有头”的合法 JPEG：SOI + APP0(JFIF) + SOF0 + EOI，供 jpegSize 读尺寸。 */
const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff])

export function tinyJpeg(w = 2880, h = 960) {
  const app0Payload = Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0]), u16(app0Payload.length + 2), app0Payload,
    Buffer.from([0xff, 0xc0]), u16(17), Buffer.from([0x08]), u16(h), u16(w),
    Buffer.from([0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]),
    Buffer.from([0xff, 0xd9]),
  ])
}
