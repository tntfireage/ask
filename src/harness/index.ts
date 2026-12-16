import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 本机其他 AI 工具（harness）的 Skills 与 MCP 配置位置注册表。
 * 新增工具时在这里补一行即可；用户也可通过配置里的
 * skills.dirs / mcp.files 追加注册表之外的路径。
 */

export type McpFileFormat = 'mcpServers' | 'claude' | 'codex' | 'opencode'

export interface McpFileSource {
  path: string
  format: McpFileFormat
  /** 来源标签，用于 /mcp 展示 */
  source: string
}

/** [来源标签, 用户级技能目录（相对 home）] */
const USER_SKILL_DIRS: Array<[string, string[]]> = [
  // 跨工具共享约定，Codex 等工具都会读取
  ['agents', ['.agents/skills']],
  ['claude', ['.claude/skills']],
  ['codex', ['.codex/skills']],
  ['cursor', ['.cursor/skills']],
  ['trae', ['.trae/skills', '.trae-cn/skills']],
  ['qoder', ['.qoder/skills', '.qoder-cn/skills']],
  ['dsh', ['.dsh/skills']],
  ['flint', ['.flint/skills', '.flint/user_skills', '.flintcode/skills']],
  ['qwen', ['.qwen/skills']],
  ['lingma', ['.lingma/skills']],
  ['gemini', ['.gemini/skills']],
  ['windsurf', ['.codeium/windsurf/skills']],
  ['opencode', ['.config/opencode/skills', '.config/opencode/skill']],
  ['cline', ['.cline/skills']],
  ['roo', ['.roo/skills']],
  ['kiro', ['.kiro/skills']],
  ['kilo', ['.kilocode/skills']],
  ['goose', ['.config/goose/skills']],
  ['continue', ['.continue/skills']],
  ['amp', ['.config/amp/skills']],
  ['crush', ['.config/crush/skills']],
  ['copilot', ['.copilot/skills']],
]

/** [来源标签, 项目级技能目录（相对项目根）] */
const PROJECT_SKILL_DIRS: Array<[string, string[]]> = [
  ['agents', ['.agents/skills']],
  ['claude', ['.claude/skills']],
  ['codex', ['.codex/skills']],
  ['cursor', ['.cursor/skills']],
  ['qoder', ['.qoder/skills']],
]

/** [来源标签, 用户级 MCP 配置文件（相对 home 或绝对路径函数）] */
const USER_MCP_FILES: Array<[string, string[]]> = [
  ['claude', ['.claude.json']],
  ['codex', ['.codex/config.toml']],
  ['cursor', ['.cursor/mcp.json']],
  ['trae', ['Library/Application Support/Trae/User/mcp.json']],
  ['trae-cn', ['Library/Application Support/Trae CN/User/mcp.json']],
  ['qoder', ['.qoder/mcp.json', '.qoder/shared_client/mcp.json', '.qoder-cn/mcp.json']],
  ['flint', ['.flint/config/mcp.json', '.flintcode/config/mcp.json']],
  ['qwen', ['.qwen/settings.json']],
  ['lingma', ['.lingma/lingma_mcp.json']],
  ['marscode', ['.marscode/IDEA.mcp.config.json']],
  ['gemini', ['.gemini/settings.json']],
  ['windsurf', ['.codeium/windsurf/mcp_config.json']],
  ['opencode', ['.config/opencode/opencode.json']],
  ['continue', ['.continue/config.json']],
  ['kiro', ['.kiro/settings/mcp.json']],
]

/** [来源标签, 项目级 MCP 配置文件（相对项目根）] */
const PROJECT_MCP_FILES: Array<[string, string]> = [
  ['claude', '.mcp.json'],
  ['cursor', '.cursor/mcp.json'],
]

export interface SkillRoot {
  source: string
  dir: string
}

function formatForPath(source: string, path: string): McpFileFormat {
  if (source === 'codex' || path.endsWith('.toml')) {
    return 'codex'
  }
  if (source === 'claude' || source === 'trae' || source === 'trae-cn') {
    return 'claude'
  }
  if (source === 'opencode') {
    return 'opencode'
  }
  return 'mcpServers'
}

/**
 * 读取 Claude Code 插件里的技能目录。
 * installed_plugins.json 记录安装路径，settings.json 的 enabledPlugins 控制启停。
 */
function claudePluginSkillDirs(home: string): string[] {
  const pluginsFile = join(home, '.claude', 'plugins', 'installed_plugins.json')
  if (!existsSync(pluginsFile)) {
    return []
  }

  let registry: unknown
  try {
    registry = JSON.parse(readFileSync(pluginsFile, 'utf8'))
  } catch {
    return []
  }
  const plugins =
    registry && typeof registry === 'object'
      ? (registry as Record<string, unknown>).plugins
      : undefined
  if (!plugins || typeof plugins !== 'object') {
    return []
  }

  const enabled = readEnabledPlugins(home)
  const dirs: string[] = []
  for (const [key, entries] of Object.entries(plugins as Record<string, unknown>)) {
    if (enabled.get(key) === false) {
      continue
    }
    if (!Array.isArray(entries)) {
      continue
    }
    for (const entry of entries) {
      const installPath =
        entry && typeof entry === 'object'
          ? (entry as Record<string, unknown>).installPath
          : undefined
      if (typeof installPath !== 'string' || installPath === '') {
        continue
      }
      const skills = join(installPath, 'skills')
      if (existsSync(skills)) {
        dirs.push(skills)
      }
    }
  }
  return dirs
}

function readEnabledPlugins(home: string): Map<string, boolean> {
  const settingsFile = join(home, '.claude', 'settings.json')
  const result = new Map<string, boolean>()
  if (!existsSync(settingsFile)) {
    return result
  }
  try {
    const data = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    const map = data.enabledPlugins
    if (map && typeof map === 'object') {
      for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
        result.set(key, value !== false)
      }
    }
  } catch {
    // settings.json 损坏时视为全部启用
  }
  return result
}

/** 用户级技能目录，按优先级从高到低（ask 自身目录由调用方单独处理） */
export function inheritedUserSkillRoots(home: string = homedir()): SkillRoot[] {
  const roots: SkillRoot[] = []
  for (const [source, dirs] of USER_SKILL_DIRS) {
    for (const dir of dirs) {
      roots.push({ source, dir: join(home, dir) })
    }
  }
  for (const dir of claudePluginSkillDirs(home)) {
    roots.push({ source: 'claude', dir })
  }
  return roots
}

/** 项目级技能目录，按优先级从高到低 */
export function inheritedProjectSkillRoots(cwd: string): SkillRoot[] {
  const roots: SkillRoot[] = []
  for (const [source, dirs] of PROJECT_SKILL_DIRS) {
    for (const dir of dirs) {
      roots.push({ source, dir: join(cwd, dir) })
    }
  }
  return roots
}

/** 用户级 MCP 配置文件，按优先级从高到低 */
export function inheritedUserMcpFiles(home: string = homedir()): McpFileSource[] {
  const files: McpFileSource[] = []
  for (const [source, paths] of USER_MCP_FILES) {
    for (const path of paths) {
      const absolute = join(home, path)
      files.push({ path: absolute, format: formatForPath(source, absolute), source })
    }
  }
  return files
}

/** 项目级 MCP 配置文件，按优先级从高到低 */
export function inheritedProjectMcpFiles(cwd: string): McpFileSource[] {
  return PROJECT_MCP_FILES.map(([source, path]) => ({
    path: join(cwd, path),
    format: formatForPath(source, path),
    source,
  }))
}

export function expandHomePath(path: string, home: string = homedir()): string {
  if (path === '~') {
    return home
  }
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}
