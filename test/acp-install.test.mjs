import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'
import { installVibeAcp, ownVibeAcpPath, tarBinary, tarInvocation } from '../src/acp/install.mjs'

// A minimal ustar entry: enough for the system tar (bsdtar/GNU tar) to unpack.
function tarGz(entries) {
  const blocks = []
  for (const { name, data } of entries) {
    const content = Buffer.from(data)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header, content)
    const pad = (512 - (content.length % 512)) % 512
    if (pad) blocks.push(Buffer.alloc(pad))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

function serve(payload) {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
      res.end(payload)
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}/` })
    })
  })
}

const NAME = 'vibe-acp-linux-x86_64-3.2.0.tar.gz'

async function withServer(archive, run) {
  const { server, base } = await serve(archive)
  try {
    return await run(base)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'magpie-install-'))
}

test('installVibeAcp downloads, verifies and unpacks the pinned release', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: '#!/bin/sh\necho ok\n' }])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const root = tempRoot()
  try {
    await withServer(archive, (base) => installVibeAcp({
      platform: 'linux',
      arch: 'x64',
      assets: { 'linux-x64': { name: NAME, sha256 } },
      fetch: (url, init) => fetch(url, init),
      installBase: base,
      env: { MAGPIE_MISTRAL_POOL_HOME: root },
      home: root,
    }))
    const exe = ownVibeAcpPath({ env: { MAGPIE_MISTRAL_POOL_HOME: root }, home: root, platform: 'linux' })
    assert.equal(existsSync(exe), true)
    assert.match(readFileSync(exe, 'utf8'), /echo ok/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installVibeAcp refuses a checksum mismatch and leaves no binary', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: 'x' }])
  const root = tempRoot()
  try {
    await assert.rejects(
      withServer(archive, (base) => installVibeAcp({
        platform: 'linux',
        arch: 'x64',
        assets: { 'linux-x64': { name: NAME, sha256: '0'.repeat(64) } },
        fetch: (url, init) => fetch(url, init),
        installBase: base,
        env: { MAGPIE_MISTRAL_POOL_HOME: root },
        home: root,
      })),
      (error) => error.code === 'CHECKSUM_MISMATCH',
    )
    const exe = ownVibeAcpPath({ env: { MAGPIE_MISTRAL_POOL_HOME: root }, home: root, platform: 'linux' })
    assert.equal(existsSync(exe), false)
    const leftovers = readdirSync(join(root, 'vibe-acp')).filter((n) => n.startsWith('.download') || n.startsWith('.unpack'))
    assert.deepEqual(leftovers, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installVibeAcp uses the fetch it is handed (the proxy transport)', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: 'x' }])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const root = tempRoot()
  let calls = 0
  try {
    await withServer(archive, (base) => installVibeAcp({
      platform: 'linux',
      arch: 'x64',
      assets: { 'linux-x64': { name: NAME, sha256 } },
      fetch: (url, init) => { calls += 1; return fetch(url, init) },
      installBase: base,
      env: { MAGPIE_MISTRAL_POOL_HOME: root },
      home: root,
    }))
    assert.equal(calls, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installVibeAcp aborts before downloading when the signal is already set', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: 'x' }])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const root = tempRoot()
  const controller = new AbortController()
  controller.abort()
  try {
    await assert.rejects(
      withServer(archive, (base) => installVibeAcp({
        platform: 'linux',
        arch: 'x64',
        assets: { 'linux-x64': { name: NAME, sha256 } },
        fetch: (url, init) => fetch(url, init),
        installBase: base,
        env: { MAGPIE_MISTRAL_POOL_HOME: root },
        home: root,
        signal: controller.signal,
      })),
      (error) => error.name === 'AbortError',
    )
    const exe = ownVibeAcpPath({ env: { MAGPIE_MISTRAL_POOL_HOME: root }, home: root, platform: 'linux' })
    assert.equal(existsSync(exe), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installVibeAcp refuses a download larger than maxBytes', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: 'x' }])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const root = tempRoot()
  try {
    await assert.rejects(
      withServer(archive, (base) => installVibeAcp({
        platform: 'linux',
        arch: 'x64',
        assets: { 'linux-x64': { name: NAME, sha256 } },
        fetch: (url, init) => fetch(url, init),
        installBase: base,
        env: { MAGPIE_MISTRAL_POOL_HOME: root },
        home: root,
        maxBytes: 8,
      })),
      (error) => error.code === 'DOWNLOAD_TOO_LARGE',
    )
    const exe = ownVibeAcpPath({ env: { MAGPIE_MISTRAL_POOL_HOME: root }, home: root, platform: 'linux' })
    assert.equal(existsSync(exe), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installVibeAcp reports an unsupported platform instead of downloading', async () => {
  await assert.rejects(
    installVibeAcp({ platform: 'plan9', arch: 'mips' }),
    (error) => error.code === 'NO_ASSET',
  )
})

test('installVibeAcp replaces an existing copy without losing the directory', async () => {
  const archive = tarGz([{ name: 'vibe-acp', data: 'new-binary' }])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const root = tempRoot()
  try {
    const exe = ownVibeAcpPath({ env: { MAGPIE_MISTRAL_POOL_HOME: root }, home: root, platform: 'linux' })
    mkdirSync(join(root, 'vibe-acp', '3.2.0'), { recursive: true })
    writeFileSync(exe, 'old-binary')
    await withServer(archive, (base) => installVibeAcp({
      platform: 'linux',
      arch: 'x64',
      assets: { 'linux-x64': { name: NAME, sha256 } },
      fetch: (url, init) => fetch(url, init),
      installBase: base,
      env: { MAGPIE_MISTRAL_POOL_HOME: root },
      home: root,
    }))
    assert.equal(readFileSync(exe, 'utf8'), 'new-binary')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runTar hands tar relative names so a Windows drive letter never reads as a host', () => {
  // GNU tar treats the "C:" in an absolute Windows path as a remote host; the
  // invocation must therefore pass names relative to the archive's own dir.
  const dir = mkdtempSync(join(tmpdir(), 'magpie-tar-inv-'))
  try {
    const inv = tarInvocation(join(dir, '.download-abc-vibe-acp.tar.gz'), join(dir, '.unpack-abc'))
    assert.equal(inv.args[1], '.download-abc-vibe-acp.tar.gz')
    assert.equal(inv.args[3], '.unpack-abc')
    assert.ok(!inv.args.join(' ').includes(':'), 'no drive colon in tar arguments')
    if (process.platform === 'win32') {
      const win = tarInvocation('C:\\Users\\x\\a.tar.gz', 'C:\\Users\\x\\out')
      assert.deepEqual(win.args, ['-xf', 'a.tar.gz', '-C', 'out'])
      assert.ok(!win.args.join(' ').includes(':'), win.args.join(' '))
      assert.match(win.file, /tar(\.exe)?$/i)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
