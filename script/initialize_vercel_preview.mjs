import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { stdin, stdout } from 'node:process'

const root = path.resolve(import.meta.dirname, '..')
const runtimeDir = path.join(os.homedir(), 'AppData', 'Local', 'CanvasLMS', 'vercel-preview')
const runtimeCompose = path.join(runtimeDir, 'compose.yml')
const runtimeDatabase = path.join(runtimeDir, 'database.yml')
const runtimeSecurity = path.join(runtimeDir, 'security.yml')

function prompt(question, defaultValue = '') {
  const rl = createInterface({ input: stdin, output: stdout })
  const suffix = defaultValue ? ` [${defaultValue}]` : ''
  return new Promise(resolve => rl.question(`${question}${suffix}: `, answer => {
    rl.close()
    resolve(answer.trim() || defaultValue)
  }))
}

function promptSecret(question) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Run this from an interactive PowerShell terminal so secrets can be entered without echo.')
  }

  return new Promise((resolve, reject) => {
    let value = ''
    stdout.write(`${question}: `)
    stdin.setRawMode(true)
    stdin.resume()

    const finish = result => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdout.write('\n')
      if (result === null) reject(new Error('Canceled.'))
      else resolve(result)
    }

    const onData = buffer => {
      for (const char of buffer.toString('utf8')) {
        if (char === '\u0003') return finish(null)
        if (char === '\r' || char === '\n') return finish(value)
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else if (char >= ' ' && char !== '\u007f') value += char
      }
    }

    stdin.on('data', onData)
  })
}

function runDocker(args, env) {
  const result = spawnSync('docker.exe', ['compose', ...args], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Docker Compose failed with exit code ${result.status ?? 'unknown'}.`)
}

function composeFiles() {
  const envPath = path.join(root, '.env')
  const envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''
  const composeLine = envText.split(/\r?\n/).find(line => /^\s*COMPOSE_FILE\s*=/.test(line))

  if (composeLine) {
    const value = composeLine.slice(composeLine.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '')
    const files = value.split(/[,;]/).map(file => file.trim()).filter(Boolean)
    if (files.length) return files.map(file => path.resolve(root, file))
  }

  const files = [path.join(root, 'docker-compose.yml')]
  const override = path.join(root, 'docker-compose.override.yml')
  if (fs.existsSync(override)) files.push(override)
  return files
}

function yamlPath(value) {
  return `'${value.replaceAll('\\', '/').replaceAll("'", "''")}'`
}

async function main() {
  console.log('This initializes the Preview Neon database, then restarts local Canvas against it.')
  const rotated = await prompt('Have you rotated the Neon password exposed in chat and updated Vercel Preview DATABASE_URL? (yes/no)')
  if (rotated.toLowerCase() !== 'yes') throw new Error('Rotate the Neon password and update the Preview DATABASE_URL first.')

  const valuesSaved = await prompt('Have you saved the two stable Canvas keys and set those same keys in Vercel Preview? (yes/no)')
  if (valuesSaved.toLowerCase() !== 'yes') throw new Error('Set and save the same Canvas keys in Vercel Preview before continuing.')

  const databaseUrl = await promptSecret('Paste the rotated Preview Neon DATABASE_URL (hidden)')
  let databaseHost
  try {
    databaseHost = new URL(databaseUrl).hostname
  } catch {
    throw new Error('That does not look like a valid PostgreSQL URL.')
  }
  if (!databaseHost.endsWith('.neon.tech')) throw new Error('The URL is not a Neon hostname; stopping to protect the wrong database.')

  const encryptionKey = await promptSecret('Paste CANVAS_SECURITY_ENCRYPTION_KEY (hidden)')
  const jwtKey = await promptSecret('Paste CANVAS_SECURITY_JWT_ENCRYPTION_KEY (hidden)')
  if (encryptionKey.length < 20) throw new Error('The Canvas encryption key must be at least 20 characters.')
  if (jwtKey.length !== 64) throw new Error('The Canvas JWT key must be exactly 64 characters.')

  const email = await prompt('Canvas administrator email')
  if (!email.includes('@')) throw new Error('Enter a valid administrator email address.')
  const password = await promptSecret('Canvas administrator password (hidden)')
  if (password.length < 8) throw new Error('Use an administrator password with at least 8 characters.')
  const accountName = await prompt('Canvas account name', 'English Learning Site')
  if (!accountName) throw new Error('The Canvas account name cannot be empty.')

  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    CANVAS_SECURITY_ENCRYPTION_KEY: encryptionKey,
    CANVAS_SECURITY_JWT_ENCRYPTION_KEY: jwtKey,
    CANVAS_LMS_ADMIN_EMAIL: email,
    CANVAS_LMS_ADMIN_PASSWORD: password,
    CANVAS_LMS_ACCOUNT_NAME: accountName,
    CANVAS_LMS_STATS_COLLECTION: 'opt_out',
    RAILS_ENV: 'development',
  }

  fs.mkdirSync(runtimeDir, { recursive: true })
  const databaseConfig = `development: &default\n  adapter: postgresql\n  url: <%= ENV.fetch("DATABASE_URL") %>\n  encoding: utf8\n  timeout: 5000\n  prepared_statements: false\nproduction:\n  <<: *default\n`
  const securityConfig = `development: &default\n  encryption_key: <%= ENV.fetch("CANVAS_SECURITY_ENCRYPTION_KEY") %>\n  jwt_encryption_keys:\n    - <%= ENV.fetch("CANVAS_SECURITY_JWT_ENCRYPTION_KEY") %>\n  lti_iss: 'https://canvas.instructure.com'\nproduction:\n  <<: *default\n`
  fs.writeFileSync(runtimeDatabase, databaseConfig, 'utf8')
  fs.writeFileSync(runtimeSecurity, securityConfig, 'utf8')

  const dbMount = yamlPath(runtimeDatabase)
  const securityMount = yamlPath(runtimeSecurity)
  const composeConfig = `services:\n  web:\n    environment:\n      DATABASE_URL: \${DATABASE_URL}\n      CANVAS_SECURITY_ENCRYPTION_KEY: \${CANVAS_SECURITY_ENCRYPTION_KEY}\n      CANVAS_SECURITY_JWT_ENCRYPTION_KEY: \${CANVAS_SECURITY_JWT_ENCRYPTION_KEY}\n      RAILS_ENV: development\n    volumes:\n      - type: bind\n        source: ${dbMount}\n        target: /usr/src/app/config/database.yml\n        read_only: true\n      - type: bind\n        source: ${securityMount}\n        target: /usr/src/app/config/security.yml\n        read_only: true\n  jobs:\n    environment:\n      DATABASE_URL: \${DATABASE_URL}\n      CANVAS_SECURITY_ENCRYPTION_KEY: \${CANVAS_SECURITY_ENCRYPTION_KEY}\n      CANVAS_SECURITY_JWT_ENCRYPTION_KEY: \${CANVAS_SECURITY_JWT_ENCRYPTION_KEY}\n      RAILS_ENV: development\n    volumes:\n      - type: bind\n        source: ${dbMount}\n        target: /usr/src/app/config/database.yml\n        read_only: true\n      - type: bind\n        source: ${securityMount}\n        target: /usr/src/app/config/security.yml\n        read_only: true\n`
  fs.writeFileSync(runtimeCompose, composeConfig, 'utf8')

  const files = [...composeFiles(), runtimeCompose]
  const composeArgs = files.flatMap(file => ['-f', file])
  const info = spawnSync('docker.exe', ['info', '--format', '{{.ServerVersion}}'], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (info.error || info.status !== 0) throw new Error('Docker Desktop is not available. Start Docker Desktop and run this helper again.')

  console.log(`\nTargeting Neon host: ${databaseHost}`)
  console.log('Running Canvas initial setup. This creates the schema and the administrator account.\n')
  runDocker([...composeArgs, 'run', '--rm', '-e', 'CANVAS_LMS_ADMIN_EMAIL', '-e', 'CANVAS_LMS_ADMIN_PASSWORD', '-e', 'CANVAS_LMS_ACCOUNT_NAME', '-e', 'CANVAS_LMS_STATS_COLLECTION=opt_out', 'web', 'bundle', 'exec', 'rake', 'db:initial_setup'], env)

  console.log('\nSetup succeeded. Restarting the local web and jobs containers against Neon Preview.\n')
  runDocker([...composeArgs, 'stop', 'web', 'jobs'], env)
  runDocker([...composeArgs, 'up', '-d', 'web', 'jobs'], env)

  console.log('\nCanvas is running locally at http://localhost:3000 and using the Preview Neon database.')
  console.log('The database URL and keys were not written to the helper config files.')
  console.log(`Runtime config templates are in ${runtimeDir}; keep them while these containers run.`)
}

main().catch(error => {
  console.error(`\nStopped: ${error.message}`)
  process.exitCode = 1
})
