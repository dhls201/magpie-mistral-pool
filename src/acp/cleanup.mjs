// Every live bridge and every runner directory it created, so a child process
// or a temp tree is never left behind: on dispose, on process exit, and once per
// bridge for runner directories an earlier crash orphaned.
//
// killTree comes straight from config.mjs: this module never imports the bridge
// itself, only the duck-typed conversations it exposes.

import { readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { killTree } from './config.mjs'

const live = new Set()
let exitHook = false

export function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once('exit', () => {
    for (const bridge of live) {
      for (const conv of bridge.conversations.values()) {
        killTree(conv.child, { force: true })
        removeRunnerDir(conv.runnerDir)
        conv.runnerDir = undefined
      }
    }
  })
}

let orphanCleanupScheduled = false

export function removeRunnerDir(dir) {
  if (!dir) return
  try {
    // Windows can keep a killed child's directory handles a little past the
    // kill; give the removal a wider window before the OS temp sweeper inherits.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // vibe-acp may still hold a file; the OS temp cleaner sweeps leftovers
  }
}

export function liveRunnerDirs() {
  const dirs = new Set()
  for (const bridge of live) {
    for (const conv of bridge.conversations.values()) {
      if (conv.runnerDir) dirs.add(conv.runnerDir)
    }
  }
  return dirs
}

export function scheduleOrphanRunnerCleanup() {
  if (orphanCleanupScheduled) return
  orphanCleanupScheduled = true
  const timer = setTimeout(() => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    const liveDirs = liveRunnerDirs()
    let entries
    try {
      entries = readdirSync(tmpdir(), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('magpie-vibe-acp-')) continue
      const full = join(tmpdir(), entry.name)
      if (liveDirs.has(full)) continue
      try {
        if (statSync(full).mtimeMs < cutoff) removeRunnerDir(full)
      } catch {
        // entry vanished or is locked; leave it for the next run
      }
    }
  }, 1_000)
  timer.unref?.()
}

/** Track a bridge so its children are reaped when the process exits. */
export function registerLive(bridge) {
  live.add(bridge)
  installExitHook()
}

/** Stop tracking a bridge that disposed itself. */
export function unregisterLive(bridge) {
  live.delete(bridge)
}
