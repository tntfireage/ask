import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'

export const SkillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  project: z.boolean().default(true),
  maxSkills: z.number().int().positive().default(200),
  /** 是否复用本机其他 AI 工具（Claude Code、Codex、Cursor…）已安装的技能 */
  inherit: z.boolean().default(true),
  /** 追加的用户级技能目录，支持 ~ 开头 */
  dirs: z.array(z.string().min(1)).default([]),
})

export const McpConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxTools: z.number().int().positive().default(128),
  /** 是否复用本机其他 AI 工具（Claude Code、Codex、Cursor…）已配置的 MCP 服务器 */
  inherit: z.boolean().default(true),
  /** 追加的 MCP 配置文件（JSON 或 TOML），支持 ~ 开头 */
  files: z.array(z.string().min(1)).default([]),
})

export const ModelProfileSchema = z.object({
  /** 模型配置名称，用于切换 */
  name: z.string().trim().min(1),
  provider: z.string().min(1).default('openai-compatible'),
  base_url: z.string().min(1),
  model: z.string().min(1),
  api_key: z.string().min(1).nullable(),
  temperature: z.number().min(0).max(2).default(0),
  context_window_tokens: z.number().int().positive().default(128_000),
  context_evict_ratio: z.number().gt(0).max(1).default(0.95),
  /** 为 true 时表示当前活跃模型 */
  activeModel: z.boolean().default(false),
})

export type ModelProfile = z.infer<typeof ModelProfileSchema>

export const ConfigSchema = z
  .object({
  provider: z.string().min(1).default('openai-compatible'),
  language: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,32}$/)
    .default('zh'),
  base_url: z.string().min(1).default('https://api.openai.com/v1'),
  model: z.string().min(1).default('gpt-4o-mini'),
  api_key: z.string().min(1).nullable().default(null),
  max_steps: z.number().int().positive().default(12),
  command_timeout_ms: z.number().int().positive().default(30_000),
  max_output_bytes: z.number().int().positive().default(262_144),
  temperature: z.number().min(0).max(2).default(0),
  context_window_tokens: z.number().int().positive().default(128_000),
  context_evict_ratio: z.number().gt(0).max(1).default(0.95),
  skills: SkillsConfigSchema.default({
    enabled: true,
    project: true,
    maxSkills: 200,
    inherit: true,
    dirs: [],
  }),
  mcp: McpConfigSchema.default({ enabled: true, maxTools: 128, inherit: true, files: [] }),
  /** 多模型配置；每项自带 base_url/model/api_key 等连接参数；为空时使用顶层配置 */
  models: z.array(ModelProfileSchema).default([]),
})
  .superRefine((config, ctx) => {
    const names = new Set<string>()
    let activeCount = 0
    config.models.forEach((profile, index) => {
      if (names.has(profile.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['models', index, 'name'],
          message: `模型名称重复: ${profile.name}`,
        })
      }
      names.add(profile.name)
      if (profile.activeModel) {
        activeCount += 1
      }
    })
    if (config.models.length > 0 && activeCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['models'],
        message: '配置了 models 时必须且只能有一个模型的 activeModel 为 true',
      })
    }
  })

export type AskConfig = z.infer<typeof ConfigSchema>

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export function askHome(): string {
  return process.env.ASK_HOME && process.env.ASK_HOME.trim() !== ''
    ? process.env.ASK_HOME
    : join(homedir(), '.ask')
}

export function configPath(): string {
  return join(askHome(), 'config.json')
}

export function historyPath(): string {
  return join(askHome(), 'history')
}

export function logPath(): string {
  return join(askHome(), 'logs', 'error.jsonl')
}

export function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return resolve(a) === resolve(b)
  }
}

export function defaultConfigJson(): string {
  return `${JSON.stringify(
    {
      language: 'zh',
      max_steps: 12,
      command_timeout_ms: 30_000,
      max_output_bytes: 262_144,
      skills: { enabled: true, project: true, maxSkills: 200, inherit: true, dirs: [] },
      mcp: { enabled: true, maxTools: 128, inherit: true, files: [] },
      models: [
        {
          name: 'default',
          provider: 'openai-compatible',
          base_url: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          api_key: null,
          temperature: 0,
          context_window_tokens: 128_000,
          context_evict_ratio: 0.95,
          activeModel: true,
        },
      ],
    },
    null,
    2,
  )}\n`
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
      return `  - ${path}: ${issue.message}`
    })
    .join('\n')
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  const withoutEndpoint = trimmed.replace(/\/chat\/completions$/i, '')
  return withoutEndpoint === '' ? trimmed : withoutEndpoint
}

export function loadConfig(path: string = configPath()): AskConfig {
  if (!existsSync(path)) {
    throw new ConfigError(`配置文件不存在: ${path}\n运行 ask model 创建并编辑配置。`)
  }

  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new ConfigError(`无法读取配置文件 ${path}: ${(error as Error).message}`)
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw new ConfigError(
      `配置文件不是合法 JSON (${path}): ${(error as Error).message}`,
    )
  }

  const record = data as Record<string, unknown>
  const chinese = prefersChinese(record?.language)
  if (record && typeof record === 'object' && 'api_key_env' in record) {
    throw new ConfigError(
      chinese
        ? `配置项 api_key_env 已移除，请在 ${path} 中直接填写 api_key（运行 ask model 编辑）。`
        : `The api_key_env field has been removed. Set api_key directly in ${path} (run ask model to edit).`,
    )
  }

  return parseConfigData(data, path, chinese)
}

function parseConfigData(
  data: unknown,
  path: string,
  chinese: boolean,
): AskConfig {
  const parsed = ConfigSchema.safeParse(data)
  if (!parsed.success) {
    throw new ConfigError(
      `${chinese ? '配置校验失败' : 'Config validation failed'} (${path}):\n${formatIssues(
        parsed.error,
      )}`,
    )
  }

  return normalizeConfig(parsed.data)
}

export function resolveActiveConfig(config: AskConfig): AskConfig {
  const active = config.models.find((profile) => profile.activeModel)
  return active ? applyModelProfile(config, active) : config
}

function normalizeConfig(config: AskConfig): AskConfig {
  return {
    ...config,
    base_url: normalizeBaseUrl(config.base_url),
  }
}

export function applyModelProfile(
  base: AskConfig,
  profile: ModelProfile,
): AskConfig {
  return normalizeConfig({
    ...base,
    provider: profile.provider,
    base_url: profile.base_url,
    model: profile.model,
    api_key: profile.api_key,
    temperature: profile.temperature,
    context_window_tokens: profile.context_window_tokens,
    context_evict_ratio: profile.context_evict_ratio,
  })
}

export interface ModelListEntry {
  name: string
  active: boolean
  config: AskConfig
}

export function listModels(config: AskConfig): ModelListEntry[] {
  if (config.models.length === 0) {
    return [{ name: config.model, active: true, config }]
  }

  return config.models.map((profile) => ({
    name: profile.name,
    active: profile.activeModel,
    config: applyModelProfile(config, profile),
  }))
}

export function switchActiveModel(
  name: string,
  path: string = configPath(),
): AskConfig {
  if (!existsSync(path)) {
    throw new ConfigError(`配置文件不存在: ${path}\n运行 ask model 创建并编辑配置。`)
  }

  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new ConfigError(`无法读取配置文件 ${path}: ${(error as Error).message}`)
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw new ConfigError(
      `配置文件不是合法 JSON (${path}): ${(error as Error).message}`,
    )
  }

  const chinese = prefersChinese(
    (data as Record<string, unknown> | null)?.language,
  )
  const config = parseConfigData(data, path, chinese)

  if (!config.models.some((profile) => profile.name === name)) {
    throw new ConfigError(
      chinese
        ? `未找到模型配置 "${name}"，可用模型: ${
            config.models.map((profile) => profile.name).join(', ') || '(无)'
          }`
        : `Model profile "${name}" not found. Available: ${
            config.models.map((profile) => profile.name).join(', ') || '(none)'
          }`,
    )
  }

  const record = data as Record<string, unknown>
  const models = record.models as Array<Record<string, unknown>>
  for (const profile of models) {
    profile.activeModel = profile.name === name
  }
  record.models = models

  try {
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
  } catch (error) {
    throw new ConfigError(
      chinese
        ? `无法写入配置文件 ${path}: ${(error as Error).message}`
        : `Failed to write config ${path}: ${(error as Error).message}`,
    )
  }

  return resolveActiveConfig(loadConfig(path))
}

function prefersChinese(language: unknown): boolean {
  return (
    typeof language !== 'string' ||
    language.trim() === '' ||
    language.trim().toLowerCase().startsWith('zh')
  )
}

export function resolveApiKey(config: AskConfig): string {
  if (config.api_key && config.api_key.trim() !== '') {
    return config.api_key.trim()
  }

  throw new ConfigError(
    prefersChinese(config.language)
      ? `未找到 API 密钥：请在 ${configPath()} 中填写 api_key（运行 ask model 编辑）。`
      : `No API key found. Set api_key in ${configPath()} (run ask model to edit).`,
  )
}

export function collectConfigWarnings(
  config: AskConfig,
  path: string = configPath(),
): string[] {
  const warnings: string[] = []

  if (config.api_key && config.api_key.trim() !== '') {
    try {
      const mode = statSync(path).mode & 0o777
      if ((mode & 0o077) !== 0) {
        warnings.push(
          prefersChinese(config.language)
            ? `配置文件权限为 ${mode.toString(8)}，可能被其他用户读取，建议执行 chmod 600 ${path}`
            : `Config file permissions are ${mode.toString(8)}; other users may read it. Run chmod 600 ${path}`,
        )
      }
    } catch {
      // 权限检查失败不阻塞启动
    }
  }

  return warnings
}
