import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { askHome, samePath } from '../config/config.js'
import {
  expandHomePath,
  inheritedProjectMcpFiles,
  inheritedUserMcpFiles,
  type McpFileFormat,
  type McpFileSource,
} from '../harness/index.js'

export const McpServerSchema = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().min(1).optional(),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    transport: z.enum(['stdio', 'streamable-http', 'sse']).optional(),
    disabled: z.boolean().default(false),
    timeoutMs: z.number().int().positive().default(30_000),
    disabledTools: z.array(z.string()).default([]),
    /** 来源标签：ask 自身配置不设置；继承自其他工具时为工具名 */
    source: z.string().optional(),
  })
  .superRefine((value, context) => {
    if (!value.command && !value.url) {
      context.addIssue({
        code: 'custom',
        message: 'command or url is required',
      })
    }
    if (value.command && value.url) {
      context.addIssue({
        code: 'custom',
        message: 'command and url are mutually exclusive',
      })
    }
  })

export type McpServerConfig = z.infer<typeof McpServerSchema>

export interface McpConfigResult {
  servers: Record<string, McpServerConfig>
  warnings: string[]
}

export interface LoadMcpConfigOptions {
  cwd: string
  home?: string
  /** 其他 AI 工具（Claude Code、Codex、Cursor…）已配置的 MCP 服务器是否生效 */
  inherit?: boolean
  /** 追加的 MCP 配置文件，支持 ~ 开头；按扩展名与内容识别格式 */
  files?: string[]
  /** 解析其他工具目录时的 home，默认当前用户 home */
  harnessHome?: string
  /** ${VAR} 展开所用环境，默认 process.env */
  env?: NodeJS.ProcessEnv
  enabled?: boolean
}

export function mcpConfigPath(home?: string): string {
  return join(home ?? askHome(), 'mcp.json')
}

export function projectMcpConfigPath(cwd: string): string {
  return join(cwd, '.ask', 'mcp.json')
}

export function defaultMcpConfigJson(): string {
  return `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`
}

type RawServer = Record<string, unknown>

interface NamedServer {
  name: string
  value: unknown
}

function readText(path: string, warnings: string[]): string | null {
  if (!existsSync(path)) {
    return null
  }
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    warnings.push(
      `Failed to read MCP config ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readJson(path: string, warnings: string[]): unknown {
  const raw = readText(path, warnings)
  if (raw === null) {
    return null
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    warnings.push(
      `MCP config is not valid JSON (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return null
  }
}

function readToml(path: string, warnings: string[]): unknown {
  const raw = readText(path, warnings)
  if (raw === null) {
    return null
  }
  try {
    return parseToml(raw)
  } catch (error) {
    warnings.push(
      `MCP config is not valid TOML (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return null
  }
}

function mcpServersOf(data: unknown): NamedServer[] {
  const servers = isRecord(data) ? data.mcpServers : undefined
  if (!isRecord(servers)) {
    return []
  }
  return Object.entries(servers).map(([name, value]) => ({ name, value }))
}

/** Claude Code：用户级 mcpServers 与 projects[cwd].mcpServers（项目级覆盖） */
function readClaude(data: unknown, cwd: string): NamedServer[] {
  if (!isRecord(data)) {
    return []
  }
  const merged = new Map<string, unknown>()
  for (const { name, value } of mcpServersOf(data)) {
    merged.set(name, value)
  }

  const projects = isRecord(data.projects) ? data.projects : undefined
  if (projects) {
    const candidates = [cwd]
    try {
      candidates.push(realpathSync(cwd))
    } catch {
      // cwd 不存在时只用原路径
    }
    for (const candidate of candidates) {
      const project = projects[candidate]
      if (isRecord(project) && isRecord(project.mcpServers)) {
        for (const [name, value] of Object.entries(project.mcpServers)) {
          merged.set(name, value)
        }
      }
    }
  }

  return [...merged].map(([name, value]) => {
    if (!isRecord(value)) {
      return { name, value }
    }
    const { type, ...rest } = value
    // Claude 用 type 区分传输；stdio 交给默认推断
    const transport =
      type === 'http' ? 'streamable-http' : type === 'sse' ? 'sse' : undefined
    return {
      name,
      value: transport ? { ...rest, transport } : rest,
    }
  })
}

/** Codex：[mcp_servers.<name>]，含 env_vars / startup_timeout_sec / bearer_token_env_var 等扩展 */
function readCodex(
  data: unknown,
  env: NodeJS.ProcessEnv,
): NamedServer[] {
  if (!isRecord(data) || !isRecord(data.mcp_servers)) {
    return []
  }
  const result: NamedServer[] = []
  for (const [name, value] of Object.entries(data.mcp_servers)) {
    if (!isRecord(value)) {
      result.push({ name, value })
      continue
    }
    const server: RawServer = {}
    for (const key of ['command', 'args', 'env', 'cwd', 'url'] as const) {
      if (key in value) {
        server[key] = value[key]
      }
    }
    if (value.enabled === false) {
      server.disabled = true
    }
    if (typeof value.startup_timeout_sec === 'number') {
      server.timeoutMs = Math.round(value.startup_timeout_sec * 1000)
    }
    if (Array.isArray(value.env_vars)) {
      const forwarded: Record<string, string> = {}
      for (const key of value.env_vars) {
        if (typeof key === 'string' && typeof env[key] === 'string') {
          forwarded[key] = env[key] as string
        }
      }
      if (Object.keys(forwarded).length > 0) {
        server.env = {
          ...(isRecord(server.env) ? server.env : {}),
          ...forwarded,
        }
      }
    }
    const headers: Record<string, string> = {}
    if (isRecord(value.http_headers)) {
      for (const [key, header] of Object.entries(value.http_headers)) {
        if (typeof header === 'string') {
          headers[key] = header
        }
      }
    }
    if (isRecord(value.env_http_headers)) {
      for (const [key, variable] of Object.entries(value.env_http_headers)) {
        if (typeof variable === 'string' && typeof env[variable] === 'string') {
          headers[key] = env[variable] as string
        }
      }
    }
    if (
      typeof value.bearer_token_env_var === 'string' &&
      typeof env[value.bearer_token_env_var] === 'string'
    ) {
      headers.Authorization = `Bearer ${env[value.bearer_token_env_var]}`
    }
    if (Object.keys(headers).length > 0) {
      server.headers = headers
    }
    result.push({ name, value: server })
  }
  return result
}

/** OpenCode：mcp 对象，command 为本地进程，url 为远程 */
function readOpenCode(data: unknown): NamedServer[] {
  if (!isRecord(data) || !isRecord(data.mcp)) {
    return []
  }
  return Object.entries(data.mcp).map(([name, value]) => {
    if (!isRecord(value)) {
      return { name, value }
    }
    const { enabled, type: _type, ...rest } = value
    return {
      name,
      value: enabled === false ? { ...rest, disabled: true } : rest,
    }
  })
}

function readServers(
  source: McpFileSource,
  cwd: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): NamedServer[] {
  switch (source.format) {
    case 'codex':
      return readCodex(readToml(source.path, warnings), env)
    case 'claude':
      return readClaude(readJson(source.path, warnings), cwd)
    case 'opencode':
      return readOpenCode(readJson(source.path, warnings))
    case 'mcpServers': {
      const data = readJson(source.path, warnings)
      // 其他工具的 settings.json 可能本来就没有 mcpServers，不算错误
      if (
        data !== null &&
        source.source === 'ask' &&
        !isRecord(isRecord(data) ? data.mcpServers : null)
      ) {
        warnings.push(`MCP config has no mcpServers object: ${source.path}`)
      }
      return mcpServersOf(data)
    }
  }
}

const VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** 展开 ${VAR}；未定义的变量保持原样，与其他工具行为一致 */
function expandVars(value: string, env: NodeJS.ProcessEnv): string {
  if (!value.includes('${')) {
    return value
  }
  return value.replace(VAR_PATTERN, (match, name: string) =>
    typeof env[name] === 'string' ? (env[name] as string) : match,
  )
}

function expandServerVars(server: RawServer, env: NodeJS.ProcessEnv): RawServer {
  const result: RawServer = { ...server }
  for (const key of ['command', 'cwd', 'url'] as const) {
    if (typeof result[key] === 'string') {
      result[key] = expandVars(result[key] as string, env)
    }
  }
  if (Array.isArray(result.args)) {
    result.args = result.args.map((arg) =>
      typeof arg === 'string' ? expandVars(arg, env) : arg,
    )
  }
  for (const key of ['env', 'headers'] as const) {
    if (isRecord(result[key])) {
      result[key] = Object.fromEntries(
        Object.entries(result[key]).map(([name, value]) => [
          expandVars(name, env),
          typeof value === 'string' ? expandVars(value, env) : value,
        ]),
      )
    }
  }
  return result
}

function parseServers(
  entries: NamedServer[],
  path: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
  source?: string,
): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {}
  for (const { name, value } of entries) {
    const parsed = McpServerSchema.safeParse(
      expandServerVars(isRecord(value) ? value : {}, env),
    )
    if (!parsed.success) {
      warnings.push(
        `Skipped MCP server "${name}" (${path}): ${parsed.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      )
      continue
    }
    servers[name] = source ? { ...parsed.data, source } : parsed.data
  }
  return servers
}

function readConfigFile(
  source: McpFileSource,
  cwd: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): Record<string, McpServerConfig> {
  if (!existsSync(source.path)) {
    return {}
  }
  return parseServers(
    readServers(source, cwd, env, warnings),
    source.path,
    env,
    warnings,
    source.source,
  )
}

function formatForFile(path: string): McpFileFormat {
  return path.endsWith('.toml') ? 'codex' : 'mcpServers'
}

/**
 * 按优先级从高到低合并：ask 项目级 > ask 用户级 > 配置追加文件 > 其他工具项目级 > 其他工具用户级。
 * 同名服务器先到先得，ask 自身配置排在前面的同时也优先占用 maxTools 名额。
 */
export function loadMcpConfig(
  options: LoadMcpConfigOptions,
): McpConfigResult {
  if (options.enabled === false) {
    return { servers: {}, warnings: [] }
  }

  const warnings: string[] = []
  const home = options.home ?? askHome()
  const harnessHome = options.harnessHome ?? homedir()
  const env = options.env ?? process.env

  const userPath = mcpConfigPath(home)
  const projectPath = projectMcpConfigPath(options.cwd)
  const sameProject = samePath(userPath, projectPath)

  const askFiles: McpFileSource[] = [
    { path: userPath, format: 'mcpServers', source: 'ask' },
  ]
  if (!sameProject) {
    askFiles.unshift({ path: projectPath, format: 'mcpServers', source: 'ask' })
  }

  const extraFiles: McpFileSource[] = []
  for (const file of options.files ?? []) {
    const path = expandHomePath(file, harnessHome)
    if (samePath(path, userPath) || samePath(path, projectPath)) {
      continue
    }
    const format = formatForFile(path)
    if (format === 'mcpServers' && existsSync(path)) {
      // 自定义 JSON 文件：没有 mcpServers 时尝试 OpenCode 的 mcp 对象
      const data = readJson(path, warnings)
      if (mcpServersOf(data).length === 0 && isRecord(data) && isRecord(data.mcp)) {
        extraFiles.push({ path, format: 'opencode', source: 'opencode' })
        continue
      }
    }
    extraFiles.push({ path, format, source: 'ask' })
  }

  const inheritedFiles: McpFileSource[] = []
  if (options.inherit) {
    inheritedFiles.push(...inheritedProjectMcpFiles(options.cwd))
    for (const file of inheritedUserMcpFiles(harnessHome)) {
      if (!samePath(file.path, userPath)) {
        inheritedFiles.push(file)
      }
    }
  }

  const merged: Record<string, McpServerConfig> = {}
  for (const file of [...askFiles, ...extraFiles, ...inheritedFiles]) {
    for (const [name, server] of Object.entries(
      readConfigFile(file, options.cwd, env, warnings),
    )) {
      if (!(name in merged)) {
        merged[name] = server
      }
    }
  }

  return { servers: merged, warnings }
}
