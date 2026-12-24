'use strict'

// 统一中止判据（第083轮）：只有真实信号处于 aborted，或本应用主动构造的中止哨兵，才算用户取消；
// 上游超时/网络层抛出的 AbortError（信号未中止）按普通过错处理，避免把检索超时误报为用户取消。

function abortError(message) {
  const err = new Error(message || 'AbortError: 用户已停止生成')
  err.name = 'AbortError'
  err.__sbUserAbort = true
  return err
}

function isSignalAborted(signal) {
  return Boolean(signal && signal.aborted === true)
}

function isUserAbort(err, signal) {
  if (isSignalAborted(signal)) return true
  return Boolean(err && err.__sbUserAbort === true)
}

// 让未完成 Promise 与中止信号竞速：signal abort 时立即 reject 中止错误，并吞掉原 Promise 的后续拒绝避免 unhandledRejection
function awaitWithAbort(promise, signal) {
  const p = Promise.resolve(promise)
  if (!signal || typeof signal.addEventListener !== 'function') return p
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(abortError())
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError())
    }
    const cleanup = () => {
      try { signal.removeEventListener('abort', onAbort) } catch {}
    }
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => { if (settled) return; settled = true; cleanup(); resolve(v) },
      (e) => { if (settled) return; settled = true; cleanup(); reject(e) },
    )
  })
}

module.exports = { abortError, isSignalAborted, isUserAbort, awaitWithAbort }
