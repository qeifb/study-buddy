'use strict'

// 第102轮（prompt-100 §3）：应用级统一转写队列（单队列 FIFO，跨本地单文件/批量/网址转写共用）。
// 语义：空闲时同步启动（保持原有「立即返回 started + 事件推送」节奏）；忙时入队并返回 queued:true/position，
// 不再返回 busy 拒绝。任务结束（done/fail/cancel）必须调用 finish(jobId)，自动拉起下一条。
const state = { running: null, pending: [] }

function enqueue(jobId, run) {
  const id = String(jobId || '')
  const item = { id, run: typeof run === 'function' ? run : () => {} }
  if (!state.running) {
    state.running = item
    try { item.run() } catch {}
    return { queued: false, position: 0, jobId: id }
  }
  state.pending.push(item)
  return { queued: true, position: state.pending.length + 1, jobId: id }
}

function finish(jobId) {
  if (!state.running) return
  if (jobId && state.running.id !== String(jobId)) return
  state.running = null
  while (!state.running && state.pending.length) {
    const next = state.pending.shift()
    state.running = next
    try { next.run() } catch { state.running = null }
  }
}

function isBusy() { return Boolean(state.running) }
function currentId() { return state.running ? state.running.id : '' }
function waitingCount() { return state.pending.length }
function queueIds() { return state.pending.map((x) => x.id) }
function positionOf(jobId) {
  const id = String(jobId || '')
  if (state.running && state.running.id === id) return 0
  const i = state.pending.findIndex((x) => x.id === id)
  return i < 0 ? -1 : i + 1
}
function cancelQueued(jobId) {
  const id = String(jobId || '')
  const i = state.pending.findIndex((x) => x.id === id)
  if (i < 0) return false
  state.pending.splice(i, 1)
  return true
}
// 第104轮补充：取消当前任务时一并清空等待队列中的排队任务
function cancelAllPending() {
  const n = state.pending.length
  state.pending = []
  return n
}
// 仅供测试隔离使用
function _reset() { state.running = null; state.pending = [] }

module.exports = { enqueue, finish, isBusy, currentId, waitingCount, queueIds, positionOf, cancelQueued, cancelAllPending, _reset }
