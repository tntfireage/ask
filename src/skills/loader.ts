import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'
import { askHome, samePath } from '../config/config.js'
import {
  expandHomePath,
  inheritedProjectSkillRoots,
  inheritedUserSkillRoots,
  type SkillRoot,
} from '../harness/index.js'

/** user / project 为 ask 自身目录；其余为来源工具的标签（claude、codex、cursor…） */
export type SkillSource = 'user' | 'project' | (string & {})

export interface Skill {
  name: string
  description: string
  body: string
  directory: string
  source: SkillSource
  files: string[]
}

export interface SkillLoadResult {
  skills: Skill[]
  warnings: string[]
}

export interface LoadSkillsOptions {
  cwd: string
  home?: string
  /** 其他 AI 工具（Claude Code、Codex、Cursor…）已安装的技能是否生效 */
  inherit?: boolean
  /** 追加的用户级技能目录，支持 ~ 开头 */
  dirs?: string[]
  /** 解析其他工具目录时的 home，默认当前用户 home */
  harnessHome?: string
  enabled?: boolean
  project?: boolean
  maxSkills?: number
}

const MAX_FILES = 50
const MAX_FILE_DEPTH = 3
export const DEFAULT_MAX_SKILLS = 200

function listFiles(directory: string, base: string): string[] {
  const files: string[] = []

  const walk = (current: string, depth: number): void => {
    if (depth > MAX_FILE_DEPTH || files.length >= MAX_FILES) {
      return
    }

    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        return
      }
      if (entry.isSymbolicLink()) {
        continue
      }
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(absolute, depth + 1)
      } else if (entry.isFile()) {
        files.push(relative(base, absolute))
      }
    }
  }

  walk(directory, 0)
  return files
}

function parseFrontmatter(raw: string): {
  metadata: Record<string, unknown> | null
  body: string
  error: string | null
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) {
    return { metadata: null, body: raw, error: null }
  }

  try {
    const parsed: unknown = YAML.parse(match[1])
    return {
      metadata:
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : {},
      body: raw.slice(match[0].length),
      error: null,
    }
  } catch (error) {
    return {
      metadata: null,
      body: raw,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function readSkill(
  directory: string,
  source: SkillSource,
  warnings: string[],
): Skill | null {
  const skillFile = join(directory, 'SKILL.md')
  const displayPath = `${source}:${skillFile}`

  let raw: string
  try {
    raw = readFileSync(skillFile, 'utf8')
  } catch {
    return null
  }

  const parsed = parseFrontmatter(raw)
  if (parsed.error) {
    warnings.push(`Skipped ${displayPath}: invalid frontmatter (${parsed.error})`)
    return null
  }

  const metadata = parsed.metadata ?? {}
  const directoryName = basename(directory)
  const nameValue = metadata.name
  const name =
    typeof nameValue === 'string' && nameValue.trim() !== ''
      ? nameValue.trim()
      : directoryName

  const descriptionValue = metadata.description
  const description =
    typeof descriptionValue === 'string'
      ? descriptionValue.replace(/\s+/g, ' ').trim()
      : ''
  if (description === '') {
    warnings.push(`Skipped ${displayPath}: missing description`)
    return null
  }

  return {
    name,
    description,
    body: parsed.body,
    directory,
    source,
    files: listFiles(directory, directory),
  }
}

function scanDirectory(
  root: string,
  source: SkillSource,
  warnings: string[],
): Skill[] {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return []
  }

  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    warnings.push(
      `Failed to read skill directory ${root}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return []
  }

  const skills: Skill[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const entryPath = join(root, entry.name)
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = statSync(entryPath).isDirectory()
      } catch {
        warnings.push(`Skipped ${source}:${entryPath}: broken symlink`)
        continue
      }
    }
    if (!isDirectory) {
      continue
    }
    const skill = readSkill(entryPath, source, warnings)
    if (skill) {
      skills.push(skill)
    }
  }
  return skills
}

function realDirectory(directory: string): string {
  try {
    return realpathSync(directory)
  } catch {
    return resolve(directory)
  }
}

/**
 * 按优先级从高到低扫描：ask 项目级 > ask 用户级 > 配置追加目录 > 其他工具项目级 > 其他工具用户级。
 * 同名技能先到先得；同一物理目录（符号链接）只加载一次，并保留高优先级来源标签。
 */
export function loadSkills(options: LoadSkillsOptions): SkillLoadResult {
  if (options.enabled === false) {
    return { skills: [], warnings: [] }
  }

  const warnings: string[] = []
  const byName = new Map<string, Skill>()
  const seenDirectories = new Set<string>()

  const harnessHome = options.harnessHome ?? homedir()
  const home = options.home ?? askHome()
  const userRoot = join(home, 'skills')
  const projectRoot = join(options.cwd, '.ask', 'skills')

  const groups: SkillRoot[][] = []
  if (options.project !== false && !samePath(userRoot, projectRoot)) {
    groups.push([{ source: 'project', dir: projectRoot }])
  }
  groups.push([{ source: 'user', dir: userRoot }])
  groups.push(
    (options.dirs ?? []).map((dir) => ({
      source: 'user' as SkillSource,
      dir: expandHomePath(dir, harnessHome),
    })),
  )
  if (options.inherit) {
    if (options.project !== false) {
      groups.push(
        inheritedProjectSkillRoots(options.cwd)
          .reverse()
          .filter((root) => !samePath(root.dir, projectRoot)),
      )
    }
    groups.push(
      inheritedUserSkillRoots(harnessHome)
        .reverse()
        .filter((root) => !samePath(root.dir, userRoot)),
    )
  }

  for (const group of groups) {
    for (const root of group) {
      for (const skill of scanDirectory(root.dir, root.source, warnings)) {
        const real = realDirectory(skill.directory)
        if (seenDirectories.has(real)) {
          continue
        }
        seenDirectories.add(real)
        if (!byName.has(skill.name)) {
          byName.set(skill.name, skill)
        }
      }
    }
  }

  let skills = [...byName.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  )

  const maxSkills = options.maxSkills ?? DEFAULT_MAX_SKILLS
  if (skills.length > maxSkills) {
    skills = skills.slice(0, maxSkills)
  }

  return { skills, warnings }
}