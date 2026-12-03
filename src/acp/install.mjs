// Where this plugin keeps a `vibe-acp` it installs itself. The copy lives under
// the plugin's own data root (never on the user's PATH) so a user-installed
// `uv tool install mistral-vibe` always wins; `ownVibeAcpPath()` is the last
// resort in `resolveVibeAcp()`.
import { homedir } from 'node:os'
import { join } from 'node:path'

// Pinned so a download is reproducible and its SHA-256 can be checked.
export const VIBE_VERSION = '3.2.0'

export function ownVibeAcpPath({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const configured = String(env.MAGPIE_MISTRAL_POOL_HOME ?? '').trim()
  const root = configured || join(home, '.magpie-mistral-pool')
  return join(root, 'vibe-acp', VIBE_VERSION, platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp')
}
