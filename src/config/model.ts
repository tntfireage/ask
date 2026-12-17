import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { messages } from '../i18n.js'
import { displayWidth } from '../repl/style.js'
import {
  ConfigError,
  configPath,
  defaultConfigJson,
  listModels,
  loadConfig,
  resolveActiveConfig,
  switchActiveModel,
} from './config.js'

export interface ModelCommandOptions {
  path?: string
  env?: NodeJS.ProcessEnv
  out?: (text: string) => void
  err?: (text: string) => void
  language?: string
}

export function ensureConfigTemplate(
  path: string = configPath(),
  content: string = defaultConfigJson(),
): boolean {
  if (existsSync(path)) {
    return false
  }

  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(path, content, { mode: 0o600 })

  try {
    chmodSync(dir, 0o700)
    chmodSync(path, 0o600)
  } catch {
    // 权限收紧失败不影响可用性
  }

  return true
}

function commandExists(name: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync('which', [name], { env, stdio: 'ignore' })
  return result.status === 0
}

export function pickEditor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.ASK_EDITOR?.trim()
  if (override) {
    return override
  }

  if (platform === 'darwin' && commandExists('open', env)) {
    return 'open'
  }

  const explicit = env.EDITOR?.trim() || env.VISUAL?.trim()
  if (explicit) {
    return explicit
  }

  for (const candidate of ['nano', 'vi', 'vim']) {
    if (commandExists(candidate, env)) {
      return candidate
    }
  }

  return 'vi'
}

export function runModelCommand(options: ModelCommandOptions = {}): number {
  const path = options.path ?? configPath()
  const env = options.env ?? process.env
  const out = options.out ?? ((text: string) => process.stdout.write(text))
  const err = options.err ?? ((text: string) => process.stderr.write(text))
  const text = messages(options.language ?? 'zh').model

  let created = false
  try {
    created = ensureConfigTemplate(path)
  } catch (error) {
    err(`${text.createFailed(path, (error as Error).message)}\n`)
    return 1
  }

  if (created) {
    out(`${text.createdTemplate(path)}\n`)
  }
  out(`${text.opening(path)}\n`)

  const editor = pickEditor(env)
  const result = spawnSync(editor, [path], {
    env,
    stdio: 'inherit',
    shell: editor.includes(' '),
  })

  if (result.error) {
    err(`${text.editorFailed(editor, result.error.message)}\n`)
    return 1
  }

  if (typeof result.status === 'number' && result.status !== 0) {
    err(`${text.editorExit(editor, result.status)}\n`)
    return result.status
  }

  return 0
}

function displayHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl
  }
}

export function formatModelList(
  language: string,
  path: string = configPath(),
): string {
  const config = resolveActiveConfig(loadConfig(path))
  const text = messages(language).model
  const entries = listModels(config).map((entry) => ({
    name: entry.name,
    model: entry.config.model,
    api: displayHost(entry.config.base_url),
    active: entry.active ? text.activeMark : text.inactiveMark,
  }))

  const nameWidth = Math.max(
    displayWidth(text.table.name),
    ...entries.map((entry) => displayWidth(entry.name)),
  )
  const modelWidth = Math.max(
    displayWidth(text.table.model),
    ...entries.map((entry) => displayWidth(entry.model)),
  )
  const apiWidth = Math.max(
    displayWidth(text.table.api),
    ...entries.map((entry) => displayWidth(entry.api)),
  )
  const pad = (value: string, width: number): string =>
    `${value}${' '.repeat(Math.max(0, width - displayWidth(value)))}`

  const lines = [
    `${pad(text.table.name, nameWidth)}  ${pad(
      text.table.model,
      modelWidth,
    )}  ${pad(text.table.api, apiWidth)}  ${text.table.active}`,
    ...entries.map(
      (entry) =>
        `${pad(entry.name, nameWidth)}  ${pad(
          entry.model,
          modelWidth,
        )}  ${pad(entry.api, apiWidth)}  ${entry.active}`,
    ),
  ]
  return `${lines.join('\n')}\n`
}

export interface ModelActionOptions {
  path?: string
  out?: (text: string) => void
  err?: (text: string) => void
  language?: string
}

export function runModelListCommand(options: ModelActionOptions = {}): number {
  const path = options.path ?? configPath()
  const out = options.out ?? ((text: string) => process.stdout.write(text))
  const err = options.err ?? ((text: string) => process.stderr.write(text))
  const language = options.language ?? 'zh'

  try {
    out(formatModelList(language, path))
    return 0
  } catch (error) {
    if (error instanceof ConfigError) {
      err(`${error.message}\n`)
      return 1
    }
    throw error
  }
}

export function runModelUseCommand(
  name: string,
  options: ModelActionOptions = {},
): number {
  const path = options.path ?? configPath()
  const out = options.out ?? ((text: string) => process.stdout.write(text))
  const err = options.err ?? ((text: string) => process.stderr.write(text))
  const text = messages(options.language ?? 'zh').model

  if (name.trim() === '') {
    err(`${text.switchUsage}\n`)
    return 1
  }

  try {
    const config = switchActiveModel(name.trim(), path)
    out(`${text.switched(name.trim(), config.model)}\n`)
    return 0
  } catch (error) {
    if (error instanceof ConfigError) {
      err(`${error.message}\n`)
      return 1
    }
    throw error
  }
}
