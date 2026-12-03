// Where this plugin keeps a `vibe-acp` it installs itself. The copy lives under
// the plugin's own data root (never on the user's PATH) so a user-installed
// `uv tool install mistral-vibe` always wins; `ownVibeAcpPath()` is the last
// resort in `resolveVibeAcp()`.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'

// Pinned so a download is reproducible and its SHA-256 can be checked.
export const VIBE_VERSION = '3.2.0'

const RELEASES = `https://github.com/mistralai/mistral-vibe/releases/download/v${VIBE_VERSION}/`
export const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024

// The official v3.2.0 release assets and their SHA-256, cross-checked against
// GitHub's release `digest` on 2026-12-03 (GitHub's own hash of the asset, not
// a Mistral signature). An asset whose checksum fails is never unpacked or run.
export const ASSETS = {
  'darwin-arm64': { name: `vibe-acp-darwin-aarch64-${VIBE_VERSION}.tar.gz`, sha256: '3427003aa8d6a06c9a65b0d4e438187f0ac7aabe0d0eb5441fe78005d928eaf2' },
  'darwin-x64': { name: `vibe-acp-darwin-x86_64-${VIBE_VERSION}.tar.gz`, sha256: '0723dcde2562131381fcc9229b47f7e51948c0b275aa348d5928dea35b5e411b' },
  'linux-arm64': { name: `vibe-acp-linux-aarch64-${VIBE_VERSION}.tar.gz`, sha256: 'e3293694474efe4a69226f29c3237cd6646a50f1ee9b87a5a5989dce694d08a0' },
  'linux-x64': { name: `vibe-acp-linux-x86_64-${VIBE_VERSION}.tar.gz`, sha256: 'ce794df91ba1ec189369e85405500424965c356104e0ba20e6ac865196565777' },
  'win32-x64': { name: `vibe-acp-windows-x86_64-${VIBE_VERSION}.zip`, sha256: '3debbd8bb287560f60cadef656aeab93d2b8bbfe60e1cf2f7a1569aaa04f0f00' },
}

export function assetFor(platform = process.platform, arch = process.arch, assets = ASSETS) {
  return assets[`${platform}-${arch}`] ?? null
}

export function ownVibeAcpPath({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const configured = String(env.MAGPIE_MISTRAL_POOL_HOME ?? '').trim()
  const root = configured || join(home, '.magpie-mistral-pool')
  return join(root, 'vibe-acp', VIBE_VERSION, platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp')
}

function abortError(signal) {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError')
}

function tag() {
  return randomBytes(6).toString('hex')
}

// Streams the response into `file` while hashing it, refusing to buffer more
// than `maxBytes` in memory or on disk. Uses the caller's fetch (the plugin's
// resolved-proxy transport), never globalThis.fetch's own environment guess.
async function downloadTo(url, file, { fetchImpl, signal, maxBytes, hash }) {
  const response = await fetchImpl(url, { signal, redirect: 'follow' })
  if (!response?.ok) {
    const error = new Error(`downloading vibe-acp answered ${response?.status ?? 'no response'}`)
    error.code = 'DOWNLOAD_FAILED'
    throw error
  }
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error(`vibe-acp asset is ${declared} bytes, over the ${maxBytes}-byte limit`)
    error.code = 'DOWNLOAD_TOO_LARGE'
    throw error
  }
  const out = createWriteStream(file)
  let total = 0
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.length
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          const error = new Error(`vibe-acp download exceeded the ${maxBytes}-byte limit`)
          error.code = 'DOWNLOAD_TOO_LARGE'
          throw error
        }
        hash.update(chunk)
        if (!out.write(chunk)) await once(out, 'drain')
      }
    } else {
      const bytes = Buffer.from(await response.arrayBuffer())
      total = bytes.length
      if (total > maxBytes) {
        const error = new Error(`vibe-acp download exceeded the ${maxBytes}-byte limit`)
        error.code = 'DOWNLOAD_TOO_LARGE'
        throw error
      }
      hash.update(bytes)
      out.write(bytes)
    }
  } finally {
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())))
  }
  return total
}

// GNU tar reads a Windows drive letter in an absolute path (`C:\...`) as a
// remote host ("Cannot connect to C:"), so a bare `spawn('tar', ['-xf', 'C:\...'])`
// breaks wherever Git's GNU tar sits ahead of System32's bsdtar on PATH. On win32,
// prefer the system bsdtar (it also unpacks the release `.zip`); everywhere, hand
// tar relative names from the archive's own directory so no argument ever holds a
// colon. Both GNU tar and bsdtar accept the relative form.
export function tarBinary(platform = process.platform) {
  if (platform === 'win32') {
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const system = join(root, 'System32', 'tar.exe')
    if (existsSync(system)) return system
  }
  return 'tar'
}

export function tarInvocation(archive, dir, platform = process.platform) {
  const cwd = dirname(archive)
  return {
    file: tarBinary(platform),
    cwd,
    args: ['-xf', relative(cwd, archive), '-C', relative(cwd, dir)],
  }
}

function runTar(archive, dir, signal) {
  return new Promise((resolve, reject) => {
    const { file, cwd, args } = tarInvocation(archive, dir)
    let child
    try {
      child = spawn(file, args, { cwd, windowsHide: true, signal, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000) })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`tar exited with ${code}: ${stderr.trim().split('\n').pop() || 'no output'}`))
    })
  })
}

// Swap the fresh tree in without a window where the old copy is gone: move the
// old directory aside, rename the new one in, and roll back if that fails.
function replaceDir(staging, final) {
  const backup = `${final}.backup-${tag()}`
  let moved = false
  try {
    if (existsSync(final)) {
      renameSync(final, backup)
      moved = true
    }
    renameSync(staging, final)
  } catch (error) {
    if (moved) {
      try { renameSync(backup, final) } catch {}
    }
    throw error
  }
  if (moved) rmSync(backup, { recursive: true, force: true })
}

/**
 * Download, verify and unpack the pinned vibe-acp release into the plugin's own
 * folder. Returns the executable path. `fetch` must be the plugin's proxy-aware
 * transport; the default global fetch is only a last resort for tests/embedders.
 */
export async function installVibeAcp({
  signal,
  fetch: fetchImpl = globalThis.fetch,
  assets = ASSETS,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  installBase,
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  log,
} = {}) {
  const asset = assetFor(platform, arch, assets)
  if (!asset) {
    const error = new Error(`Mistral publishes no vibe-acp for ${platform} ${arch}; install it with \`uv tool install --python 3.14 mistral-vibe\``)
    error.code = 'NO_ASSET'
    throw error
  }
  const base = String(installBase ?? env.VIBE_BRIDGE_INSTALL_BASE ?? '').trim() || RELEASES
  const url = new URL(asset.name, base.endsWith('/') ? base : `${base}/`).href
  const exePath = ownVibeAcpPath({ env, home, platform })
  // The version directory is what gets swapped in wholesale; the download and
  // staging trees sit beside it (never inside), so renaming the old version
  // aside cannot carry the staging tree with it.
  const versionDir = dirname(exePath)
  const parent = dirname(versionDir)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const id = tag()
  const archive = join(parent, `.download-${id}-${asset.name}`)
  const staging = join(parent, `.unpack-${id}`)
  const hash = createHash('sha256')
  try {
    if (signal?.aborted) throw abortError(signal)
    const bytes = await downloadTo(url, archive, { fetchImpl, signal, maxBytes, hash })
    const actual = hash.digest('hex')
    if (actual.toLowerCase() !== String(asset.sha256).toLowerCase()) {
      const error = new Error(`the vibe-acp download isn't the release Mistral published (SHA-256 ${actual} != ${asset.sha256}); nothing was installed`)
      error.code = 'CHECKSUM_MISMATCH'
      throw error
    }
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    await runTar(archive, staging, signal)
    const exeName = platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp'
    const exe = join(staging, exeName)
    if (!existsSync(exe)) {
      const error = new Error('the vibe-acp archive has no vibe-acp in it')
      error.code = 'NO_BINARY'
      throw error
    }
    if (platform !== 'win32') chmodSync(exe, 0o755)
    replaceDir(staging, versionDir)
    log?.('info', `installed vibe-acp ${VIBE_VERSION} (${bytes} bytes) from ${url}`)
    return exePath
  } finally {
    rmSync(archive, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
}
