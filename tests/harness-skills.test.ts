import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadSkills } from '../src/skills/loader.js'

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writeSkill(root: string, name: string, description = `${name} skill`): string {
  const directory = join(root, name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
  )
  return directory
}

function setup() {
  const home = tempDir('ask-home-')
  const harnessHome = tempDir('ask-harness-')
  const cwd = tempDir('ask-cwd-')
  return { home, harnessHome, cwd }
}

describe('loadSkills inheritance', () => {
  it('does not read other tools unless inherit is enabled', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(harnessHome, '.claude', 'skills'), 'claude-only')

    const result = loadSkills({ cwd, home, harnessHome })

    expect(result.skills.map((skill) => skill.name)).toEqual([])
  })

  it('loads skills from known tools and labels the source', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(harnessHome, '.claude', 'skills'), 'from-claude')
    writeSkill(join(harnessHome, '.codex', 'skills'), 'from-codex')
    writeSkill(join(harnessHome, '.cursor', 'skills'), 'from-cursor')
    writeSkill(join(harnessHome, '.trae', 'skills'), 'from-trae')
    writeSkill(join(home, 'skills'), 'from-ask')

    const result = loadSkills({ cwd, home, harnessHome, inherit: true })
    const sources = Object.fromEntries(
      result.skills.map((skill) => [skill.name, skill.source]),
    )

    expect(sources).toEqual({
      'from-ask': 'user',
      'from-claude': 'claude',
      'from-codex': 'codex',
      'from-cursor': 'cursor',
      'from-trae': 'trae',
    })
    expect(result.warnings).toEqual([])
  })

  it('loads Claude plugin skills and respects enabledPlugins', () => {
    const { home, harnessHome, cwd } = setup()
    const plugins = join(harnessHome, '.claude', 'plugins')
    const enabled = join(plugins, 'cache', 'market', 'on', '1.0.0')
    const disabled = join(plugins, 'cache', 'market', 'off', '1.0.0')
    writeSkill(join(enabled, 'skills'), 'plugin-on')
    writeSkill(join(disabled, 'skills'), 'plugin-off')
    mkdirSync(plugins, { recursive: true })
    writeFileSync(
      join(plugins, 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'on@market': [{ installPath: enabled }],
          'off@market': [{ installPath: disabled }],
        },
      }),
    )
    writeFileSync(
      join(harnessHome, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'on@market': true, 'off@market': false } }),
    )

    const result = loadSkills({ cwd, home, harnessHome, inherit: true })

    expect(result.skills.map((skill) => skill.name)).toEqual(['plugin-on'])
    expect(result.skills[0].source).toBe('claude')
  })

  it('loads project-level skills from other tools with project priority', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(harnessHome, '.agents', 'skills'), 'shared', 'user version')
    writeSkill(join(cwd, '.claude', 'skills'), 'shared', 'project version')
    writeSkill(join(cwd, '.agents', 'skills'), 'agents-project')

    const result = loadSkills({ cwd, home, harnessHome, inherit: true })
    const shared = result.skills.find((skill) => skill.name === 'shared')

    expect(shared?.description).toBe('project version')
    expect(shared?.source).toBe('claude')
    expect(result.skills.map((skill) => skill.name)).toEqual([
      'agents-project',
      'shared',
    ])
  })

  it('ask skills override inherited skills with the same name', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(harnessHome, '.claude', 'skills'), 'pdf', 'claude version')
    writeSkill(join(home, 'skills'), 'pdf', 'ask version')

    const result = loadSkills({ cwd, home, harnessHome, inherit: true })

    expect(result.skills).toHaveLength(1)
    expect(result.skills[0].description).toBe('ask version')
    expect(result.skills[0].source).toBe('user')
  })

  it('deduplicates symlinks pointing to the same directory', () => {
    const { home, harnessHome, cwd } = setup()
    const target = writeSkill(join(harnessHome, '.agents', 'skills'), 'baoyu')
    mkdirSync(join(harnessHome, '.claude', 'skills'), { recursive: true })
    symlinkSync(target, join(harnessHome, '.claude', 'skills', 'baoyu'))
    // 用户当前的做法：~/.ask/skills 里放符号链接指向其他工具
    mkdirSync(join(home, 'skills'), { recursive: true })
    symlinkSync(target, join(home, 'skills', 'baoyu'))

    const result = loadSkills({ cwd, home, harnessHome, inherit: true })

    expect(result.skills.map((skill) => skill.name)).toEqual(['baoyu'])
    expect(result.skills[0].source).toBe('user')
  })

  it('skips project skills when project is disabled', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(cwd, '.claude', 'skills'), 'project-claude')
    writeSkill(join(harnessHome, '.claude', 'skills'), 'user-claude')

    const result = loadSkills({ cwd, home, harnessHome, inherit: true, project: false })

    expect(result.skills.map((skill) => skill.name)).toEqual(['user-claude'])
  })

  it('supports extra dirs with ~ expanded against harnessHome', () => {
    const { home, harnessHome, cwd } = setup()
    writeSkill(join(harnessHome, '.deepseek-harness', 'skills'), 'deepseek')

    const result = loadSkills({
      cwd,
      home,
      harnessHome,
      dirs: ['~/.deepseek-harness/skills'],
    })

    expect(result.skills.map((skill) => skill.name)).toEqual(['deepseek'])
    expect(result.skills[0].source).toBe('user')
  })
})
