import { PassThrough } from 'node:stream'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConversationSession } from '../src/agent/session.js'
import { Logger } from '../src/log/writer.js'
import { QueryHistory } from '../src/repl/history.js'
import { Repl, type HistorySelector } from '../src/repl/repl.js'
import { buildSystemPrompt } from '../src/prompts/system.js'
import type { Skill } from '../src/skills/loader.js'
import type { McpManager } from '../src/mcp/manager.js'

function tempHistoryFile(queries: string[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ask-repl-')), 'history')
  writeFileSync(
    path,
    queries.map((q) => JSON.stringify({ q, ts: 't' })).join('\n') + '\n',
    'utf8',
  )
  return path
}

function createRepl(options: {
  queries?: string[]
  selector?: HistorySelector
  historyPath?: string
  skills?: Skill[]
  mcpManager?: McpManager
}): {
  repl: Repl
  prefilled: string[]
  session: ConversationSession
  output: () => string
} {
  const input = new PassThrough()
  const chunks: string[] = []
  const output = {
    write: (text: string) => {
      chunks.push(text)
      return true
    },
  } as unknown as NodeJS.WritableStream
  const prefilled: string[] = []
  const session = new ConversationSession({
    systemPrompt: buildSystemPrompt('zh'),
    contextWindowTokens: 128_000,
    evictRatio: 0.95,
  })

  const repl = new Repl({
    input,
    output,
    session,
    skills: options.skills,
    mcpManager: options.mcpManager,
    loadRuntime: false,
    history: new QueryHistory(
      options.historyPath ?? tempHistoryFile(options.queries ?? []),
    ),
    logger: new Logger(join(mkdtempSync(join(tmpdir(), 'ask-repl-log-')), 'e.jsonl')),
    selector: options.selector,
    prefill: (text) => prefilled.push(text),
  })

  return {
    repl,
    prefilled,
    session,
    output: () => chunks.join(''),
  }
}

const pdfSkill: Skill = {
  name: 'pdf',
  description: 'Extract text from PDF files',
  body: '# PDF skill\n\nUse pdftotext.',
  directory: '/tmp/skills/pdf',
  source: 'user',
  files: ['SKILL.md', 'scripts/extract.sh'],
}

describe('Repl commands', () => {
  it('lists loaded skills with their source', async () => {
    const { repl, output } = createRepl({ skills: [pdfSkill] })

    await repl.handleLine('/skills')

    expect(output()).toContain('名称')
    expect(output()).toContain('pdf')
    expect(output()).toContain('user')
    expect(output()).toContain('Extract text from PDF files')
    repl.close()
  })

  it('loads a skill into the conversation manually', async () => {
    const { repl, session, output } = createRepl({ skills: [pdfSkill] })

    await repl.handleLine('/skill pdf')

    expect(output()).toContain('已加载技能: pdf')
    expect(
      session.getMessages().some((message) =>
        message.content?.includes('Use pdftotext.'),
      ),
    ).toBe(true)
    repl.close()
  })

  it('reports unknown skills and missing names', async () => {
    const { repl, output } = createRepl({ skills: [pdfSkill] })

    await repl.handleLine('/skill nope')
    expect(output()).toContain('未知技能: nope')

    await repl.handleLine('/skill')
    expect(output()).toContain('用法: /skill <name>')
    repl.close()
  })

  it('shows MCP server status', async () => {
    const manager = {
      statuses: () => [
        { name: 'mock', state: 'ready', toolCount: 2 },
        { name: 'bad', state: 'failed', toolCount: 0, error: 'boom' },
      ],
    } as unknown as McpManager
    const { repl, output } = createRepl({ mcpManager: manager })

    await repl.handleLine('/mcp')

    expect(output()).toContain('名称')
    expect(output()).toContain('mock')
    expect(output()).toContain('ready')
    expect(output()).toContain('2')
    expect(output()).toContain('bad')
    expect(output()).toContain('failed')
    expect(output()).toContain('boom')
    repl.close()
  })

  it('reports when no MCP servers are configured', async () => {
    const { repl, output } = createRepl({})

    await repl.handleLine('/mcp')

    expect(output()).toContain('未配置 MCP 服务器')
    repl.close()
  })
  it('fills the input with the selected history entry', async () => {
    let received: string[] = []
    const { repl, prefilled } = createRepl({
      queries: ['older question', 'newer question'],
      selector: {
        async select(choices) {
          received = choices
          return 'older question'
        },
      },
    })

    await repl.handleLine('/history')

    expect(received).toEqual(['newer question', 'older question'])
    expect(prefilled).toEqual(['older question'])
    repl.close()
  })

  it('leaves the input unchanged when history selection is cancelled', async () => {
    const { repl, prefilled } = createRepl({
      queries: ['question'],
      selector: { async select() { return null } },
    })

    await repl.handleLine('/history')

    expect(prefilled).toEqual([])
    repl.close()
  })

  it('clears the conversation context on /clear', async () => {
    const { repl, session } = createRepl({})
    session.addUser('previous')
    session.addAssistant('answer')

    await repl.handleLine('/clear')

    expect(session.isCleared).toBe(true)
    repl.close()
  })

  it('treats an absolute path starting with / as a query', async () => {
    const originalAskHome = process.env.ASK_HOME
    process.env.ASK_HOME = mkdtempSync(join(tmpdir(), 'ask-repl-home-'))
    try {
      const { repl, output } = createRepl({})

      await repl.handleLine('/Users/admin/project 看看这个项目')

      expect(output()).toContain('配置文件不存在')
      expect(output()).not.toContain('未知命令')
      expect(output()).not.toContain('Unknown command')
      repl.close()
    } finally {
      if (originalAskHome === undefined) {
        delete process.env.ASK_HOME
      } else {
        process.env.ASK_HOME = originalAskHome
      }
    }
  })

  it('ignores blank lines and treats unknown slash input as a query', async () => {
    const originalAskHome = process.env.ASK_HOME
    process.env.ASK_HOME = mkdtempSync(join(tmpdir(), 'ask-repl-home-'))
    try {
      const { repl, output } = createRepl({})

      await expect(repl.handleLine('   ')).resolves.toBeUndefined()
      await expect(repl.handleLine('/nope')).resolves.toBeUndefined()
      expect(output()).toContain('配置文件不存在')
      repl.close()
    } finally {
      if (originalAskHome === undefined) {
        delete process.env.ASK_HOME
      } else {
        process.env.ASK_HOME = originalAskHome
      }
    }
  })

  it('lists and switches models with /model', async () => {
    const originalAskHome = process.env.ASK_HOME
    const home = mkdtempSync(join(tmpdir(), 'ask-repl-home-'))
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        base_url: 'https://base.example.com/v1',
        model: 'base',
        models: [
          {
            name: 'deepseek',
            base_url: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            api_key: 'deepseek-key',
            activeModel: true,
          },
          {
            name: 'kimi',
            base_url: 'https://api.moonshot.cn/v1',
            model: 'kimi-k2',
            api_key: 'kimi-key',
          },
        ],
      }),
      'utf8',
    )
    process.env.ASK_HOME = home

    try {
      const { repl, output } = createRepl({})

      await repl.handleLine('/model')
      expect(output()).toContain('deepseek')
      expect(output()).toContain('kimi')

      await repl.handleLine('/model kimi')
      expect(output()).toContain('已切换活跃模型: kimi')

      await repl.handleLine('/model nope')
      expect(output()).toContain('未找到模型配置')

      repl.close()
    } finally {
      if (originalAskHome === undefined) {
        delete process.env.ASK_HOME
      } else {
        process.env.ASK_HOME = originalAskHome
      }
    }
  })

  it('handles arrow keys on wrapped multiline input without crashing', async () => {
    const input = new PassThrough() as PassThrough & {
      isTTY?: boolean
      isRaw?: boolean
      setRawMode?: (mode: boolean) => void
    }
    input.isTTY = true
    input.isRaw = true
    input.setRawMode = (mode: boolean) => {
      input.isRaw = mode
    }
    const output = new PassThrough() as PassThrough & {
      isTTY?: boolean
      columns?: number
    }
    output.isTTY = true
    output.columns = 40
    const loggerDir = mkdtempSync(join(tmpdir(), 'ask-repl-log-'))
    const repl = new Repl({
      input: input as unknown as NodeJS.ReadableStream,
      output: output as unknown as NodeJS.WritableStream,
      loadRuntime: false,
      color: false,
      history: new QueryHistory(tempHistoryFile(['old question'])),
      logger: new Logger(join(loggerDir, 'e.jsonl')),
    })

    const done = repl.start()
    await new Promise((resolve) => setTimeout(resolve, 20))
    input.write(
      `\x1b[200~/Users/admin/blender/howl_castle ${'x'.repeat(90)}\nsecond line\nthird\x1b[201~`,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    input.write('\x1b[A')
    input.write('\x1b[A')
    input.write('\x1b[A')
    await new Promise((resolve) => setTimeout(resolve, 20))
    input.end()
    await done
  })

  it('does not print the welcome page when output is not a TTY', async () => {
    const input = new PassThrough()
    const chunks: string[] = []
    const output = {
      write: (text: string) => {
        chunks.push(text)
        return true
      },
    } as unknown as NodeJS.WritableStream

    const repl = new Repl({
      input,
      output,
      loadRuntime: false,
      history: new QueryHistory(tempHistoryFile([])),
      logger: new Logger(
        join(mkdtempSync(join(tmpdir(), 'ask-repl-log-')), 'e.jsonl'),
      ),
    })

    const done = repl.start()
    input.write('exit\n')
    await done

    const text = chunks.join('')
    expect(text).not.toContain('_    ____')
    expect(text).not.toContain('直接输入问题')
  })
})
