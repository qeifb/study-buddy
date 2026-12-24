'use strict'

// 共享 JSZip 加载器（vendor/pptx/jszip.js，MIT/GPLv3 双许可）
const fs = require('node:fs')
const path = require('node:path')

let cached = null

function loadJSZip() {
  if (cached) return cached
  const vendorDir = path.join(__dirname, '..', 'vendor', 'pptx')
  const src = fs.readFileSync(path.join(vendorDir, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, vendorDir)
  cached = mod.exports.default || mod.exports
  return cached
}

async function makeZip(files, opts) {
  const JSZip = loadJSZip()
  const zip = new JSZip()
  for (const [name, content] of files) {
    if (content && typeof content === 'object' && content.buffer !== undefined) zip.file(name, content.buffer)
    else if (Buffer.isBuffer(content)) zip.file(name, content)
    else zip.file(name, String(content === undefined || content === null ? '' : content))
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', ...(opts && typeof opts === 'object' ? opts : {}) })
}

async function readZip(buf) {
  const JSZip = loadJSZip()
  const zip = await JSZip.loadAsync(buf)
  const out = new Map()
  for (const name of Object.keys(zip.files || {})) {
    const f = zip.files[name]
    if (f && f.dir) continue
    out.set(name, await f.async('nodebuffer'))
  }
  return out
}

module.exports = { loadJSZip, makeZip, readZip }
