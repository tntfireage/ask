import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadMcpConfig } from '../src/mcp/config.js'

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(data), 'utf8')
}

function setup() {
  const home = tempDir('ask-home-')
  const cwd = tempDir('ask-cwd-')
  return { home, harnessHome: home, cwd }
}

describe('loadMcpConfig inheritance', () => {
  it('does not read other tools unless inherit is enabled', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.claude.json'), {
      mcpServers: { rea: { command: 'npx' } },
    })

    const result = loadMcpConfig({ cwd, home, harnessHome })

    expect(result.servers).toEqual({})
  })

  it('reads Claude user servers and maps transport types', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.claude.json'), {
      mcpServers: {
        rea: { type: 'stdio', command: 'npx', args: ['-y', 'rea-agents', 'mcp'] },
        galaxy: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' } },
        legacy: { type: 'sse', url: 'https://example.com/sse' },
      },
    })

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true, env: {} })

    expect(result.warnings).toEqual([])
    expect(result.servers.rea).toMatchObject({
      command: 'npx',
      args: ['-y', 'rea-agents', 'mcp'],
      source: 'claude',
    })
    expect(result.servers.rea.transport).toBeUndefined()
    expect(result.servers.galaxy).toMatchObject({
      transport: 'streamable-http',
      headers: { Authorization: 'Bearer t' },
    })
    expect(result.servers.legacy.transport).toBe('sse')
  })

  it('lets Claude project-scoped servers override user-scoped ones', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.claude.json'), {
      mcpServers: { blender: { command: 'user' } },
      projects: { [cwd]: { mcpServers: { blender: { command: 'project' } } } },
    })

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true })

    expect(result.servers.blender.command).toBe('project')
  })

  it('reads Codex config.toml including codex-specific fields', () => {
    const { home, harnessHome, cwd } = setup()
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `
[model_providers]
  [model_providers.ep]
    name = "ep"

[mcp_servers]
  [mcp_servers.gitnexus]
    command = "/opt/homebrew/bin/gitnexus"
    args = ["mcp"]

  [mcp_servers.node_repl]
    command = "node_repl"
    args = []
    env_vars = ["HOME", "MISSING_VAR"]
    startup_timeout_sec = 120
    enabled = false

  [mcp_servers.remote]
    url = "https://example.com/mcp"
    bearer_token_env_var = "REMOTE_TOKEN"
    http_headers = { "X-Tenant" = "demo" }
    env_http_headers = { "X-Env" = "HOME" }
`,
    )

    const result = loadMcpConfig({
      cwd,
      home,
      harnessHome,
      inherit: true,
      env: { HOME: '/Users/demo', REMOTE_TOKEN: 'secret' },
    })

    expect(result.warnings).toEqual([])
    expect(result.servers.gitnexus).toMatchObject({
      command: '/opt/homebrew/bin/gitnexus',
      args: ['mcp'],
      source: 'codex',
    })
    expect(result.servers.node_repl).toMatchObject({
      disabled: true,
      timeoutMs: 120_000,
      env: { HOME: '/Users/demo' },
    })
    expect(result.servers.remote).toMatchObject({
      url: 'https://example.com/mcp',
      headers: {
        Authorization: 'Bearer secret',
        'X-Tenant': 'demo',
        'X-Env': '/Users/demo',
      },
    })
  })

  it('reads cursor-style mcpServers files from several tools', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: { 'figma': { command: 'npx', args: ['figma-developer-mcp'] } },
    })
    writeJson(join(home, '.qwen', 'settings.json'), {
      theme: 'dark',
      mcpServers: { qwen: { command: 'qwen-mcp' } },
    })
    writeJson(join(home, '.gemini', 'settings.json'), { theme: 'dark' })
    writeJson(
      join(home, 'Library', 'Application Support', 'Trae CN', 'User', 'mcp.json'),
      { mcpServers: { lark: { command: 'npx' } } },
    )

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true, env: {} })

    expect(result.warnings).toEqual([])
    expect(result.servers.figma.source).toBe('cursor')
    expect(result.servers.qwen.source).toBe('qwen')
    expect(result.servers.lark.source).toBe('trae-cn')
  })

  it('reads OpenCode mcp objects', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.config', 'opencode', 'opencode.json'), {
      mcp: {
        local: { command: 'npx', args: ['-y', 'server'], enabled: false },
        remote: { url: 'https://example.com/mcp', headers: { 'X-Api-Key': 'k' } },
      },
    })

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true, env: {} })

    expect(result.servers.local).toMatchObject({ command: 'npx', disabled: true })
    expect(result.servers.remote).toMatchObject({
      url: 'https://example.com/mcp',
      headers: { 'X-Api-Key': 'k' },
    })
  })

  it('reads project-level .mcp.json and expands ${VAR}', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: {
        files: { command: 'npx', args: ['-y', 'server', '${HOME}/srv'], env: { TOKEN: '${TOKEN}' } },
      },
    })

    const result = loadMcpConfig({
      cwd,
      home,
      harnessHome,
      inherit: true,
      env: { HOME: '/Users/demo' },
    })

    expect(result.servers.files.args).toEqual(['-y', 'server', '/Users/demo/srv'])
    expect(result.servers.files.env).toEqual({ TOKEN: '${TOKEN}' })
    expect(result.servers.files.source).toBe('claude')
  })

  it('prefers the first tool when names collide, with ask always winning', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.claude.json'), {
      mcpServers: { shared: { command: 'claude' }, askOnly: { command: 'ask-user' } },
    })
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: { shared: { command: 'cursor' } },
    })
    writeJson(join(home, 'mcp.json'), {
      mcpServers: { shared: { command: 'ask' }, inherited: { command: 'ask-override' } },
    })
    writeJson(join(cwd, '.cursor', 'mcp.json'), {
      mcpServers: { inherited: { command: 'cursor-project' } },
    })

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true, env: {} })

    expect(result.servers.shared.command).toBe('ask')
    expect(result.servers.askOnly.command).toBe('ask-user')
    expect(result.servers.inherited.command).toBe('ask-override')
    expect(Object.keys(result.servers)).toEqual(['shared', 'inherited', 'askOnly'])
    expect(result.servers.shared.source).toBe('ask')
  })

  it('supports extra files in JSON and TOML formats', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, 'deepseek-mcp.json'), {
      mcpServers: { deepseek: { command: 'deepseek-mcp' } },
    })
    mkdirSync(join(home, 'toml'), { recursive: true })
    writeFileSync(
      join(home, 'toml', 'config.toml'),
      '[mcp_servers.other]\ncommand = "other-mcp"\n',
    )

    const result = loadMcpConfig({
      cwd,
      home,
      harnessHome,
      files: ['~/deepseek-mcp.json', '~/toml/config.toml'],
    })

    expect(result.servers.deepseek.command).toBe('deepseek-mcp')
    expect(result.servers.other.command).toBe('other-mcp')
  })

  it('skips invalid inherited servers with a warning instead of failing', () => {
    const { home, harnessHome, cwd } = setup()
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: { broken: { args: ['no-command'] } },
    })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(home, '.codex', 'config.toml'), 'not = [valid')

    const result = loadMcpConfig({ cwd, home, harnessHome, inherit: true, env: {} })

    expect(result.servers).toEqual({})
    expect(result.warnings).toHaveLength(2)
  })
})
