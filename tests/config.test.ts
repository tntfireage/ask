import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  collectConfigWarnings,
  defaultConfigJson,
  listModels,
  loadConfig,
  resolveActiveConfig,
  resolveApiKey,
  switchActiveModel,
} from '../src/config/config.js'

function tempConfig(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ask-config-'))
  const path = join(dir, 'config.json')
  writeFileSync(path, content, 'utf8')
  return path
}

describe('config', () => {
  it('applies defaults for a minimal config', () => {
    const path = tempConfig(
      JSON.stringify({ base_url: 'https://example.test/v1', model: 'm' }),
    )
    const config = loadConfig(path)

    expect(config.max_steps).toBe(12)
    expect(config.language).toBe('zh')
    expect(config.command_timeout_ms).toBe(30_000)
    expect(config.max_output_bytes).toBe(262_144)
    expect(config.temperature).toBe(0)
    expect(config.context_window_tokens).toBe(128_000)
    expect(config.context_evict_ratio).toBe(0.95)
    expect(config.api_key).toBeNull()
  })

  it('reports invalid JSON with the file path', () => {
    const path = tempConfig('{ not json')
    expect(() => loadConfig(path)).toThrow(ConfigError)
    expect(() => loadConfig(path)).toThrow(/不是合法 JSON/)
    expect(() => loadConfig(path)).toThrow(/config\.json/)
  })

  it('reports field-level validation errors', () => {
    const path = tempConfig(JSON.stringify({ max_steps: -1 }))
    expect(() => loadConfig(path)).toThrow(/max_steps/)
  })

  it('uses the configured api_key', () => {
    const path = tempConfig(JSON.stringify({ api_key: 'plaintext' }))
    const config = loadConfig(path)
    expect(resolveApiKey(config)).toBe('plaintext')
  })

  it('throws an actionable error when no key exists', () => {
    const path = tempConfig(JSON.stringify({ api_key: null }))
    const config = loadConfig(path)
    expect(() => resolveApiKey(config)).toThrow(/api_key/)
    expect(() => resolveApiKey(config)).toThrow(/ask model/)
  })

  it('reports a missing key in English for en configs', () => {
    const path = tempConfig(
      JSON.stringify({ language: 'en', api_key: null }),
    )
    const config = loadConfig(path)
    expect(() => resolveApiKey(config)).toThrow(/No API key/)
  })

  it('rejects the removed api_key_env field with a migration hint', () => {
    const path = tempConfig(JSON.stringify({ api_key_env: 'ASK_API_KEY' }))
    expect(() => loadConfig(path)).toThrow(/api_key_env 已移除/)
  })

  it('warns when the config file is readable by others', () => {
    const path = tempConfig(JSON.stringify({ api_key: 'plaintext' }))
    chmodSync(path, 0o644)
    const config = loadConfig(path)
    expect(collectConfigWarnings(config, path).join('\n')).toMatch(/chmod 600/)
  })

  it('template parses with all defaults', () => {
    const path = tempConfig(defaultConfigJson())
    const config = loadConfig(path)
    expect(config.context_evict_ratio).toBe(0.95)
  })

  it('normalizes a base_url that includes the chat endpoint', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://api.deepseek.com/chat/completions/',
      }),
    )
    expect(loadConfig(path).base_url).toBe('https://api.deepseek.com')
  })

  it('keeps the version path when normalizing', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://api.openai.com/v1/chat/completions',
      }),
    )
    expect(loadConfig(path).base_url).toBe('https://api.openai.com/v1')
  })

  it('accepts a language code and trims it', () => {
    const path = tempConfig(JSON.stringify({ language: '  en  ' }))
    expect(loadConfig(path).language).toBe('en')
  })

  it('rejects a language value with spaces', () => {
    const path = tempConfig(JSON.stringify({ language: 'zh CN' }))
    expect(() => loadConfig(path)).toThrow(/language/)
  })

  it('resolves the active model profile with its own connection params', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://base.example.com/v1',
        model: 'base-model',
        api_key: 'base-key',
        models: [
          {
            name: 'fast',
            base_url: 'https://fast.example.com/v1/chat/completions',
            model: 'fast-model',
            api_key: 'fast-key',
            temperature: 0.7,
            context_window_tokens: 64_000,
            context_evict_ratio: 0.8,
            activeModel: true,
          },
          {
            name: 'slow',
            base_url: 'https://slow.example.com/v1',
            model: 'slow-model',
            api_key: 'slow-key',
          },
        ],
      }),
    )

    const config = resolveActiveConfig(loadConfig(path))
    expect(config.model).toBe('fast-model')
    expect(config.base_url).toBe('https://fast.example.com/v1')
    expect(config.api_key).toBe('fast-key')
    expect(resolveApiKey(config)).toBe('fast-key')
    expect(config.temperature).toBe(0.7)
    expect(config.context_window_tokens).toBe(64_000)
    expect(config.context_evict_ratio).toBe(0.8)
  })

  it('uses the top-level config when models is empty', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://base.example.com/v1',
        model: 'base-model',
        api_key: 'base-key',
        models: [],
      }),
    )

    const config = resolveActiveConfig(loadConfig(path))
    expect(config.model).toBe('base-model')
    expect(config.base_url).toBe('https://base.example.com/v1')
  })

  it('rejects multiple active models', () => {
    const path = tempConfig(
      JSON.stringify({
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a',
            api_key: null,
            activeModel: true,
          },
          {
            name: 'b',
            base_url: 'https://b.example.com/v1',
            model: 'b',
            api_key: null,
            activeModel: true,
          },
        ],
      }),
    )

    expect(() => loadConfig(path)).toThrow(/activeModel/)
  })

  it('rejects models without an active profile', () => {
    const path = tempConfig(
      JSON.stringify({
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a',
            api_key: null,
          },
        ],
      }),
    )

    expect(() => loadConfig(path)).toThrow(/activeModel/)
  })

  it('rejects profiles missing their own base_url or api_key', () => {
    const path = tempConfig(
      JSON.stringify({
        models: [{ name: 'a', model: 'a', activeModel: true }],
      }),
    )

    expect(() => loadConfig(path)).toThrow(/base_url/)

    const missingKey = tempConfig(
      JSON.stringify({
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a',
            activeModel: true,
          },
        ],
      }),
    )
    expect(() => loadConfig(missingKey)).toThrow(/api_key/)
  })

  it('rejects duplicate model names', () => {
    const path = tempConfig(
      JSON.stringify({
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a',
            api_key: null,
          },
          {
            name: 'a',
            base_url: 'https://b.example.com/v1',
            model: 'b',
            api_key: null,
          },
        ],
      }),
    )

    expect(() => loadConfig(path)).toThrow(/模型名称重复/)
  })

  it('keeps each profile self-contained when listing models', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://base.example.com/v1',
        model: 'base-model',
        api_key: 'base-key',
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a-model',
            api_key: 'a-key',
            activeModel: true,
          },
          {
            name: 'b',
            base_url: 'https://b.example.com/v1',
            model: 'b-model',
            api_key: 'b-key',
          },
        ],
      }),
    )

    const entries = listModels(loadConfig(path))
    expect(entries.map((entry) => entry.name)).toEqual(['a', 'b'])
    expect(entries[0].active).toBe(true)
    expect(entries[0].config.base_url).toBe('https://a.example.com/v1')
    expect(entries[0].config.api_key).toBe('a-key')
    expect(entries[1].active).toBe(false)
    expect(entries[1].config.base_url).toBe('https://b.example.com/v1')
    expect(entries[1].config.api_key).toBe('b-key')
  })

  it('switches the active model profile with all its connection params', () => {
    const path = tempConfig(
      JSON.stringify({
        base_url: 'https://base.example.com/v1',
        model: 'base-model',
        api_key: 'base-key',
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a-model',
            api_key: 'a-key',
            activeModel: true,
          },
          {
            name: 'b',
            base_url: 'https://b.example.com/v1',
            model: 'b-model',
            api_key: 'b-key',
          },
        ],
      }),
    )

    const config = switchActiveModel('b', path)
    expect(config.model).toBe('b-model')
    expect(config.base_url).toBe('https://b.example.com/v1')
    expect(config.api_key).toBe('b-key')

    const saved = JSON.parse(readFileSync(path, 'utf8')) as {
      models: Array<{ name: string; activeModel: boolean }>
    }
    expect(saved.models.map((profile) => profile.activeModel)).toEqual([
      false,
      true,
    ])
    const active = resolveActiveConfig(loadConfig(path))
    expect(active.model).toBe('b-model')
    expect(active.base_url).toBe('https://b.example.com/v1')
    expect(active.api_key).toBe('b-key')
  })

  it('reports unknown model profiles when switching', () => {
    const path = tempConfig(
      JSON.stringify({
        models: [
          {
            name: 'a',
            base_url: 'https://a.example.com/v1',
            model: 'a-model',
            api_key: null,
            activeModel: true,
          },
        ],
      }),
    )

    expect(() => switchActiveModel('nope', path)).toThrow(/nope/)
  })
})
