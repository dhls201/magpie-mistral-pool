// A fixed number of resident ACP workers. A worker owns at most one live
// conversation, and a parked client tool keeps its lease until it completes.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonRpcPeer } from './jsonrpc.mjs'
import { buildChildEnv, cmdShimArgv, killTree, prepareVibeHome, resolveVibeAcp } from './config.mjs'
import { removeRunnerDir } from './cleanup.mjs'
import { AcpError, throwIfAborted } from './turn.mjs'

export class AcpProcessPool {
  constructor({ size, apiKey, options, serverName, sessionsDir, onUpdate, onRequest, onEvict, onLost, log }) {
    this.size = size
    this.apiKey = apiKey
    this.options = options
    this.serverName = serverName
    this.sessionsDir = sessionsDir
    this.onUpdate = onUpdate
    this.onRequest = onRequest
    this.onEvict = onEvict
    this.onLost = onLost
    this.log = log
    this.workers = new Set()
    this.waiters = []
    this.closed = false
    this.started = false
    this.warming = undefined
    this.restartAfter = 0
    this.replenishTimer = undefined
    this.defaultProfile = {
      model: options.prewarmModel || options.defaultModel || 'mistral-medium-latest',
      effort: options.prewarmEffort || 'high',
    }
  }

  get stats() {
    return {
      processes: this.workers.size,
      ready: [...this.workers].filter(w => w.ready).length,
      busy: [...this.workers].filter(w => w.busy).length,
      queued: this.waiters.length,
      pids: [...this.workers].map(w => w.child?.pid).filter(Boolean),
    }
  }

  async warmup(profile = this.defaultProfile) {
    if (this.closed) throw new AcpError('ACP process pool closed', 'ACP_CLOSED', 503)
    this.started = true
    if (this.warming) return this.warming
    const pending = []
    while (this.workers.size < this.size) {
      const worker = this.#create(profile)
      pending.push(worker.starting)
    }
    this.warming = Promise.allSettled(pending).finally(() => { this.warming = undefined })
    return this.warming
  }

  acquire(conv, profile, signal) {
    throwIfAborted(signal)
    if (this.closed) throw new AcpError('ACP process pool closed', 'ACP_CLOSED', 503)
    const existing = conv.worker
    // Tool continuations must bypass the FIFO: they already own this worker.
    if (existing?.ready && existing.conv === conv && existing.busy) {
      clearTimeout(existing.toolTimer)
      existing.toolTimer = undefined
      return Promise.resolve(existing)
    }
    this.started = true
    return new Promise((resolve, reject) => {
      const waiter = { conv, profile, signal, resolve, reject }
      const remove = () => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        clearTimeout(waiter.timer)
        signal?.removeEventListener('abort', waiter.abort)
      }
      waiter.abort = () => {
        remove()
        reject(new AcpError('Request aborted while waiting for an ACP worker', 'ABORTED', 499))
        this.#drain()
      }
      waiter.cleanup = remove
      waiter.timer = setTimeout(() => {
        remove()
        reject(new AcpError('Timed out waiting for an ACP worker', 'TIMEOUT', 503))
        this.#drain()
      }, Number(this.options.processQueueMs) > 0 ? Number(this.options.processQueueMs) : 120_000)
      waiter.timer.unref?.()
      signal?.addEventListener('abort', waiter.abort, { once: true })
      this.waiters.push(waiter)
      if (signal?.aborted) waiter.abort()
      else this.#drain()
    })
  }

  #drain() {
    if (this.closed) return
    while (this.waiters.length) {
      const waiter = this.waiters[0]
      const { conv, profile } = waiter
      let worker = conv.worker
      if (!worker?.ready || worker.busy) {
        const idle = [...this.workers].filter(w => w.ready && !w.busy)
        idle.sort((a, b) => Number(Boolean(a.conv)) - Number(Boolean(b.conv)) || a.lastUsed - b.lastUsed)
        worker = idle.find(w => w.profile.model === profile.model && w.profile.effort === profile.effort)
          || idle[0]
      }
      if (!worker) {
        if (this.workers.size < this.size && Date.now() >= this.restartAfter) this.#create(profile)
        break
      }
      waiter.cleanup()
      worker.busy = true
      void this.#assign(worker, waiter).then(waiter.resolve, waiter.reject)
    }
    if (this.started && this.workers.size < this.size && !this.replenishTimer) this.#scheduleReplenish()
  }

  #create(profile) {
    const worker = { profile: { ...profile }, ready: false, busy: true, lastUsed: Date.now(), dead: false }
    this.workers.add(worker) // Reserve before the first await.
    worker.starting = this.#start(worker).then(() => {
      if (this.closed || worker.dead) return
      worker.ready = true
      worker.busy = false
      worker.lastUsed = Date.now()
      this.log?.('debug', `ACP worker ready pid=${worker.child.pid}`)
      this.#drain()
    }).catch(async error => {
      this.restartAfter = Date.now() + 2_000
      const waiting = this.waiters.shift()
      if (waiting) {
        waiting.cleanup()
        waiting.reject(error)
      }
      await this.#stop(worker, error)
      this.#scheduleReplenish()
      throw error
    })
    worker.starting.catch(() => {})
    return worker
  }

  async #start(worker) {
    worker.root = mkdtempSync(join(tmpdir(), 'magpie-vibe-acp-'))
    const vibeHome = join(worker.root, 'vibe_home')
    worker.workDir = join(worker.root, 'work')
    mkdirSync(worker.workDir, { recursive: true })
    prepareVibeHome({
      vibeHome, ...worker.profile, serverName: this.serverName,
      sessionsDir: this.sessionsDir, baseUrl: this.options.baseUrl,
      sourceHome: this.options.sourceVibeHome,
    })
    const env = buildChildEnv({
      vibeHome, apiKey: this.apiKey, proxyUrl: this.options.proxyUrl,
      noProxy: this.options.noProxy, resolved: this.options.resolvedProxy,
    })
    const binary = resolveVibeAcp(this.options.vibeAcpPath)
    const args = Array.isArray(this.options.vibeAcpArgs) ? this.options.vibeAcpArgs.map(String) : []
    const launch = cmdShimArgv(binary, args)
    const child = spawn(launch.file, launch.argv, {
      cwd: worker.workDir, env, stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
    })
    worker.child = child
    worker.exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
      child.once('exit', resolve)
      child.once('error', resolve)
    })
    child.stderr?.on('data', () => {}) // Drain diagnostics without logging account data.
    worker.peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onNotification: (method, params) => {
        const conv = worker.conv
        if (conv && params?.sessionId === worker.sessionId) this.onUpdate(conv, method, params)
      },
      onRequest: (method, params) => {
        const conv = worker.conv
        if (!conv || params?.sessionId !== worker.sessionId) {
          if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } }
          throw Object.assign(new Error('Unknown ACP session'), { code: -32602 })
        }
        return this.onRequest(conv, method, params)
      },
      onClose: error => {
        if (!worker.dead) {
          void this.#stop(worker, new AcpError(error.message, 'ACP_CLOSED', 502))
          this.#scheduleReplenish()
        }
      },
    })
    child.once('error', error => worker.peer.close(error))
    const initialized = await worker.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'magpie', title: 'Magpie', version: '0.1.0' },
    }, { timeoutMs: Number(this.options.processStartMs) > 0 ? Number(this.options.processStartMs) : 20_000 })
    if (this.closed || worker.dead) throw new AcpError('ACP process pool closed during startup', 'ACP_CLOSED', 503)
    if (!initialized.agentCapabilities?.sessionCapabilities?.close) {
      throw new AcpError('Resident ACP workers require session/close support. Update Mistral Vibe.', 'BAD_REQUEST', 400)
    }
    // Initialize the harness without an inference request. Keep this empty
    // session until the first assignment, so initialization caches stay warm.
    const warm = await worker.peer.request('session/new', { cwd: worker.workDir, mcpServers: [] }, { timeoutMs: Number(this.options.sessionOpenMs) > 0 ? Number(this.options.sessionOpenMs) : 25_000 })
    if (this.closed || worker.dead) throw new AcpError('ACP process pool closed during warmup', 'ACP_CLOSED', 503)
    if (!warm?.sessionId) throw new AcpError('ACP warmup returned no sessionId', 'ACP_CLOSED', 502)
    worker.sessionId = warm.sessionId
  }

  async #assign(worker, { conv, profile, signal }) {
    try {
      throwIfAborted(signal)
      if (worker.profile.model !== profile.model || worker.profile.effort !== profile.effort) {
        // A profile is immutable for the worker. Vibe persists config changes
        // across sessions, so recycle this idle slot before changing profiles.
        await this.#stop(worker, new AcpError('ACP model profile changed', 'ACP_CLOSED', 502))
        return await this.acquire(conv, profile, signal)
      }
      if (worker.conv !== conv || !conv.alive) {
        await this.#closeSession(worker)
        throwIfAborted(signal)
        worker.conv = conv
        conv.worker = worker
        conv.child = worker.child
        conv.peer = worker.peer
        conv.runnerDir = worker.root
      }
      clearTimeout(worker.cancelTimer)
      clearTimeout(worker.toolTimer)
      worker.cancelTimer = undefined
      worker.toolTimer = undefined
      return worker
    } catch (error) {
      await this.#stop(worker, error)
      this.#scheduleReplenish()
      throw error
    }
  }

  async #closeSession(worker) {
    if (worker.sessionId) {
      await worker.peer.request('session/close', { sessionId: worker.sessionId }, { timeoutMs: 10_000 })
      worker.sessionId = undefined
    }
    if (worker.conv) {
      this.onEvict(worker.conv)
      worker.conv = undefined
    }
  }

  async openSession(worker, conv, mcpServers, signal) {
    try {
      const created = await worker.peer.request('session/new', { cwd: worker.workDir, mcpServers }, { signal, timeoutMs: Number(this.options.sessionOpenMs) > 0 ? Number(this.options.sessionOpenMs) : 25_000 })
      if (!created?.sessionId) throw new AcpError('ACP session/new returned no sessionId', 'ACP_CLOSED', 502)
      worker.sessionId = created.sessionId
      conv.sessionId = created.sessionId
    } catch (error) {
      await this.#stop(worker, error)
      this.#scheduleReplenish()
      throw error
    }
  }

  release(conv) {
    const worker = conv?.worker
    if (!worker || worker.conv !== conv || worker.dead || conv.requestActive) return
    if (conv.turn?.pendingCalls.size) {
      worker.toolTimer ??= setTimeout(() => {
        void this.#stop(worker, new AcpError('Client tool result timed out', 'TIMEOUT', 504))
        this.#scheduleReplenish()
      }, Number(this.options.toolResultTtlMs) > 0 ? Number(this.options.toolResultTtlMs) : 300_000)
      worker.toolTimer.unref?.()
      return
    }
    clearTimeout(worker.toolTimer)
    worker.toolTimer = undefined
    if (conv.activePrompt) {
      if (!conv.turn) {
        worker.cancelTimer ??= setTimeout(() => {
          void this.#stop(worker, new AcpError('ACP cancellation did not settle', 'ACP_CLOSED', 502))
          this.#scheduleReplenish()
        }, Number(this.options.cancelSettleMs) > 0 ? Number(this.options.cancelSettleMs) : 5_000)
        worker.cancelTimer.unref?.()
      }
      return
    }
    clearTimeout(worker.cancelTimer)
    worker.cancelTimer = undefined
    worker.busy = false
    worker.lastUsed = Date.now()
    this.#drain()
  }

  detach(conv) {
    const worker = conv.worker
    if (!worker || worker.conv !== conv) return
    if (conv.activePrompt) {
      void this.#stop(worker, new AcpError('Active ACP session reset', 'ACP_CLOSED', 502))
      this.#scheduleReplenish()
      return
    }
    this.onEvict(conv)
    worker.conv = undefined
    // Keep the lease until session/close finishes, including TTL eviction.
    // A new conversation must never race cleanup of the previous session.
    worker.busy = true
    clearTimeout(worker.cancelTimer)
    clearTimeout(worker.toolTimer)
    worker.cancelTimer = undefined
    worker.toolTimer = undefined
    void this.#closeSession(worker).then(() => {
      if (worker.dead || this.closed) return
      worker.busy = false
      worker.lastUsed = Date.now()
      this.#drain()
    }).catch(error => this.#stop(worker, error))
  }

  stopNow() {
    for (const worker of this.workers) {
      killTree(worker.child, { force: true })
      removeRunnerDir(worker.root)
    }
  }

  #stop(worker, error) {
    if (worker.stopping) return worker.stopping
    worker.dead = true
    worker.ready = false
    worker.busy = true
    clearTimeout(worker.cancelTimer)
    clearTimeout(worker.toolTimer)
    const conv = worker.conv
    worker.conv = undefined
    if (conv) this.onLost(conv, error)
    worker.peer?.close(error)
    killTree(worker.child)
    worker.stopping = (async () => {
      if (worker.exited) await worker.exited
      removeRunnerDir(worker.root)
      this.workers.delete(worker)
      this.#drain()
    })()
    return worker.stopping
  }

  #scheduleReplenish() {
    if (this.closed || !this.started || this.replenishTimer || this.workers.size >= this.size) return
    this.replenishTimer = setTimeout(() => {
      this.replenishTimer = undefined
      void this.warmup().catch(() => {})
    }, Math.max(2_000, this.restartAfter - Date.now()))
    this.replenishTimer.unref?.()
  }

  async close() {
    this.closed = true
    clearTimeout(this.replenishTimer)
    for (const waiter of [...this.waiters]) {
      waiter.cleanup()
      waiter.reject(new AcpError('ACP process pool closed', 'ACP_CLOSED', 503))
    }
    await Promise.all([...this.workers].map(worker => this.#stop(worker, new AcpError('ACP process pool closed', 'ACP_CLOSED', 503))))
  }
}
