#!/usr/bin/env node
import { X509Certificate } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createLinkServer, openLinkStore } from '../lib/galaxy/link.js'
import { createDecisionProvider } from '../lib/galaxy/decision-provider.js'
import { createEvoWindow } from '../lib/galaxy/evo-window.js'

function privateIpv4(host) {
  if (!host || !isIPv4(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function initialize(state, host, port = '8794', ...aliases) {
  const hosts = [...new Set([host, ...aliases])]
  if (hosts.length > 8 || !hosts.every(privateIpv4) || !/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error('Use a private IPv4 address and a port from 1024 to 65535')
  }
  mkdirSync(state, { mode: 0o700 })
  const config = join(state, 'openssl.cnf')
  writeFileSync(config, [
    '[req]', 'prompt=no', 'distinguished_name=subject', 'x509_extensions=tls',
    '[subject]', 'CN=Galaxy Brain',
    '[tls]', 'basicConstraints=critical,CA:TRUE', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
    'extendedKeyUsage=serverAuth', 'subjectAltName=' + hosts.map(address => 'IP:' + address).join(','),
  ].join('\n') + '\n', { mode: 0o600 })
  const result = spawnSync(process.env.GALAXY_OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '365',
    '-config', config, '-keyout', join(state, 'key.pem'), '-out', join(state, 'cert.pem'),
  ], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error('TLS setup failed. Check OpenSSL and initialize a fresh state directory.')
  }
  writeFileSync(join(state, 'endpoint.json'), JSON.stringify({ host, hosts, port: Number(port) }), { mode: 0o600 })
}

async function serve(store, endpoint, tls) {
  const hosts = endpoint.hosts || [endpoint.host]
  const servers = []
  let decisionTimer
  try {
    for (const host of hosts) {
      const server = createLinkServer(store, tls, {
        learningVault: resolve(process.env.GALAXY_VAULT || join(homedir(), 'GalaxyVault')),
      })
      await new Promise((done, reject) => {
        server.once('error', reject)
        server.listen(endpoint.port, host, done)
      })
      servers.push(server)
    }
    const closed = Promise.all(servers.map(server => new Promise(done => server.once('close', done))))
    const pump=()=>{void store.pumpDecisions().catch(()=>console.error('Decision processing pending; persisted state retained.'))}
    decisionTimer=setInterval(pump,1000);decisionTimer.unref();pump()
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () => servers.forEach(server => server.close()))
    }
    console.log(JSON.stringify({ brain: store.id,
      addresses: hosts.map(host => `https://${host}:${endpoint.port}`) }))
    await closed
  } finally {
    if(decisionTimer) clearInterval(decisionTimer)
    for (const server of servers) if (server.listening) server.close()
  }
}

const galaxyModules = {
  ...(await import('../lib/galaxy/index.js')),
  ...(await import('../lib/galaxy/evo.js')),
}

async function main([mode, directory, ...args]) {
  if (!['init', 'serve', 'invite', 'invite-window', 'windows', 'revoke-window', 'workers', 'dispatch', 'job', 'review', 'reconcile', 'revoke', 'task', 'task-status', 'task-evidence', 'task-auto', 'task-assign', 'experiences', 'publish-experiences', 'identity','soul-status','soul-propose','soul-proposals','soul-approve','soul-reject','soul-rollback','soul-adopt','decide','decision-status','decision-run','decision-continue','decision-assign','decisions','skills','skill','skill-check','skill-context'].includes(mode) || !directory) {
    throw new Error('Usage: galaxy-link.mjs <init|serve|invite|workers|dispatch|job|review|reconcile|revoke|task|task-auto|task-assign|task-status|task-evidence> <state-dir> [arguments]')
  }
  const state = resolve(directory)
  if (mode === 'init') return initialize(state, ...args)
  const endpoint = JSON.parse(readFileSync(join(state, 'endpoint.json'), 'utf8'))
  const store = openLinkStore(join(state, 'link.db'), {
    skillVault:resolve(process.env.GALAXY_VAULT || join(homedir(),'GalaxyVault')),
    identityDirectory: join(resolve(process.env.GALAXY_VAULT || join(homedir(), 'GalaxyVault')), '_系统'),
    soulVault: resolve(process.env.GALAXY_VAULT || join(homedir(), 'GalaxyVault')),
    decisionProvider:createDecisionProvider({vault:resolve(process.env.GALAXY_VAULT || join(homedir(),'GalaxyVault'))}),
    // Evo 懒加载：第一次收到 evo-* 操作时才打开大脑，其他窗口操作不受影响。
    evo: createEvoWindow(() => {
      const { openGalaxy } = galaxyModules
      const g = openGalaxy({ vault: resolve(process.env.GALAXY_VAULT || join(homedir(), 'GalaxyVault')) })
      process.once('exit', () => g.close())
      return galaxyModules.openEvo(g)
    }),
  })
  try {
    if(mode==='skills') console.log(JSON.stringify({skills:store.listSkills(JSON.parse(args[0]||'{}'))}))
    else if(mode==='skill-context') console.log(JSON.stringify(await store.loadSkillContext(readFileSync(0,'utf8'),JSON.parse(args[0]||'{}'))))
    else if(mode==='skill') console.log(JSON.stringify(store.skillBundle(args[0],JSON.parse(args[1]||'{}'))))
    else if(mode==='skill-check') console.log(JSON.stringify(store.checkSkill(args[0],args[1],JSON.parse(args[2]||'{}'))))
    else if(mode==='decide') {
      const input=JSON.parse(readFileSync(0,'utf8'))
      console.log(JSON.stringify({decision:store.submitDecision(input)}))
    } else if(mode==='decision-status') {
      const result=args[0] && store.decisionStatus(args[0],args.includes('--full'))
      if(!result) throw new Error('Unknown decision ID')
      console.log(JSON.stringify(result))
    } else if(mode==='decisions') console.log(JSON.stringify(store.listDecisions()))
    else if(mode==='decision-run') console.log(JSON.stringify({decision:store.runDecision(args[0])}))
    else if(mode==='decision-continue') console.log(JSON.stringify({decision:store.continueDecision(args[0],readFileSync(0,'utf8'))}))
    else if(mode==='decision-assign') console.log(JSON.stringify({decision:store.assignDecision(args[0],Number(args[1]),args[2])}))
    else if (mode === 'identity') {
      console.log(JSON.stringify({ brain_id: store.id, ...store.identity() }))
    } else if (mode === 'soul-status') {
      console.log(JSON.stringify(store.soulStatus()))
    } else if (mode === 'soul-propose') {
      console.log(JSON.stringify(store.soulPropose({ includeDecisions: args.includes('--include-decisions') })))
    } else if (mode === 'soul-proposals') {
      console.log(JSON.stringify(store.soulProposals(args[0] ? { status: args[0] } : {})))
    } else if (mode === 'soul-approve') {
      if (!args[0]) throw new Error('soul-approve needs a proposal ID.')
      console.log(JSON.stringify(store.soulApprove(args[0])))
    } else if (mode === 'soul-reject') {
      if (!args[0]) throw new Error('soul-reject needs a proposal ID.')
      console.log(JSON.stringify(store.soulReject(args[0], args.slice(1).join(' ') || undefined)))
    } else if (mode === 'soul-rollback') {
      console.log(JSON.stringify(store.soulRollback()))
    } else if (mode === 'soul-adopt') {
      console.log(JSON.stringify(store.soulAdopt(args.join(' '))))
    } else if (mode === 'experiences') {
      console.log(JSON.stringify(store.experiences()))
    } else if (mode === 'publish-experiences') {
      const vault = resolve(args[0] || process.env.GALAXY_VAULT || join(homedir(), 'GalaxyVault'))
      console.log(JSON.stringify(store.publishExperiences(vault)))
    } else if (mode === 'serve' || mode === 'invite' || mode === 'invite-window') {
      const cert = readFileSync(join(state, 'cert.pem'))
      if (mode === 'serve') return await serve(store, endpoint, { cert, key: readFileSync(join(state, 'key.pem')) })
      const address = args[0] || endpoint.host
      if (!(endpoint.hosts || [endpoint.host]).includes(address)) throw new Error('Address is not configured on this brain')
      const fields = new URLSearchParams({
        invite: store.invite(mode === 'invite-window' ? 'window' : 'worker'),
        certificate: new X509Certificate(cert).raw.toString('base64url'),
      })
      if (mode === 'invite-window') fields.set('role', 'window')
      console.log(`https://${address}:${endpoint.port}/connect#${fields}`)
    } else if (mode === 'windows') {
      console.log(JSON.stringify(store.windows()))
    } else if (mode === 'revoke-window') {
      console.log(JSON.stringify(store.revokeWindow(args[0])))
    } else if (mode === 'workers') {
      console.log(JSON.stringify(store.workers()))
    } else if (mode === 'dispatch') {
      const [worker, action, path, previous] = args
      if (!worker || !path || !['file.read', 'file.write'].includes(action)) {
        throw new Error('Dispatch needs worker ID, file.read or file.write, and a relative path.')
      }
      const task = { action, path }
      if (action === 'file.write') {
        task.text = readFileSync(0, 'utf8')
        task.previous = previous
      }
      console.log(JSON.stringify({ job: store.queue(worker, task) }))
    } else if (mode === 'task') {
      if (!args[0] || !args[1]) throw new Error('Task needs a worker ID and a file path.')
      console.log(JSON.stringify({ task: store.submitMission(args[0], args[1], readFileSync(0, 'utf8'), args[2]) }))
    } else if (mode === 'task-auto') {
      if (!args[0]) throw new Error('Automatic task needs a file path.')
      console.log(JSON.stringify({ task: store.submitAutoMission(args[0], readFileSync(0, 'utf8'), args[1]) }))
    } else if (mode === 'task-assign') {
      if (!args[0] || !args[1]) throw new Error('Assignment needs a task ID and a worker ID.')
      console.log(JSON.stringify({ task: store.assignAutoMission(args[0], args[1]) }))
    } else if (mode === 'task-evidence') {
      const evidence = args[0] && store.executionEvidence(args[0])
      if (!evidence) throw new Error('Unknown task ID.')
      console.log(JSON.stringify(evidence))
    } else if (mode === 'task-status') {
      const task = args[0] && store.missionStatus(args[0])
      if (!task) throw new Error('Unknown task ID.')
      console.log(JSON.stringify(task))
    } else if (['review', 'reconcile', 'revoke'].includes(mode)) {
      if (!args[0] || (mode === 'reconcile' && !args[1])) throw new Error('Missing job, proof or worker ID.')
      console.log(JSON.stringify(store[mode](...args)))
    } else {
      const job = args[0] && store.status(args[0])
      if (!job) throw new Error('Unknown job ID.')
      console.log(JSON.stringify(job))
    }
  } finally {
    store.close()
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
