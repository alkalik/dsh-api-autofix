#!/usr/bin/env node
/**
 * Standalone Adaptive Proxy & Prober CLI.
 * Works independently of DeepSeek Harness so Cursor, Claude Code, Cline, or any
 * OpenAI/Anthropic client can route through it:
 *
 *   node bin/proxy.js --port 18432 --upstream https://your-gateway.example/v1
 *   node bin/proxy.js --probe https://your-gateway.example/v1 --model deepseek-v4-flash --key $API_KEY
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { probeEndpoint } from '../src/core/prober.js'
import { AdapterStore } from '../src/core/store.js'
import { AdaptiveProxyServer } from '../src/proxy/server.js'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      args[key] = next
      i += 1
    } else {
      args[key] = true
    }
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(`dsh-model-adapter standalone CLI
Usage:
  Start adaptive proxy:
    node bin/proxy.js --upstream <baseURL> [--api openai-completions|openai-responses|anthropic-messages] [--port 18432] [--host 127.0.0.1] [--key <apiKey>]

  Probe an endpoint (L1-L4):
    node bin/proxy.js --probe <baseURL> --model <modelId> [--api openai-completions] [--key <apiKey>] [--tier 4]
`)
    return
  }

  const dataDir = String(args['data-dir'] ?? join(homedir(), '.dsh', 'model-adapter'))
  const store = new AdapterStore(dataDir)

  if (typeof args.probe === 'string') {
    const modelId = String(args.model ?? '')
    if (!modelId) {
      console.error('Error: --model <modelId> is required with --probe')
      process.exitCode = 1
      return
    }
    const profile = await probeEndpoint({
      baseURL: args.probe,
      api: typeof args.api === 'string' ? args.api : 'openai-completions',
      apiKey: typeof args.key === 'string' ? args.key : process.env.OPENAI_API_KEY,
      modelId,
      maxTier: Number(args.tier ?? 4),
      onProgress: ({ probeId, tier, result }) => {
        console.log(`[L${tier}] ${probeId}: ${result.status.toUpperCase()} — ${result.summary}`)
      },
    })
    store.saveProfile(profile)
    console.log('\nSynthesized compat profile:')
    console.log(JSON.stringify({ status: profile.status, compat: profile.compat, overrides: profile.overrides }, null, 2))
    return
  }

  const upstream = typeof args.upstream === 'string' ? args.upstream : process.env.UPSTREAM_BASE_URL
  if (!upstream) {
    console.error('Error: --upstream <baseURL> is required to start the standalone proxy (or pass --probe).')
    process.exitCode = 1
    return
  }

  const proxy = new AdaptiveProxyServer({
    store,
    allowDynamicUpstream: Boolean(args['allow-dynamic-upstream']),
    allowPrivateUpstream: Boolean(args['allow-private-upstream']),
    defaultUpstream: {
      baseURL: upstream,
      api: typeof args.api === 'string' ? args.api : 'openai-completions',
      apiKey: typeof args.key === 'string' ? args.key : undefined,
    },
  })
  const port = Number(args.port ?? 18432)
  const host = String(args.host ?? '127.0.0.1')
  const bound = await proxy.start(host, port)
  console.log(`Adaptive Proxy listening at http://${bound.host}:${bound.port}/v1 -> ${upstream}`)
  console.log(`Health check: http://${bound.host}:${bound.port}/health`)

  const shutdown = async () => {
    await proxy.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main()
