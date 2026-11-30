import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import test from 'node:test'

const execFileAsync = promisify(execFile)
const npmrc = await readFile(new URL('../.npmrc', import.meta.url), 'utf8')
const {devEngines} = JSON.parse(
   await readFile(new URL('../package.json', import.meta.url), 'utf8')
)
const integrity = `sha512-${createHash('sha512').update('metadata-only fixture').digest('base64')}`

async function fixture(t) {
   const directory = await mkdtemp(
      join(tmpdir(), 'k8s-bake-dependency-policy-')
   )
   t.after(() => rm(directory, {recursive: true, force: true}))
   const server = createServer((request, response) => {
      if (request.url !== '/dependency-policy-fixture') {
         response.writeHead(404).end()
         return
      }
      const versions = Object.fromEntries(
         ['1.0.0', '1.1.0'].map((version) => [
            version,
            {
               name: 'dependency-policy-fixture',
               version,
               dist: {
                  integrity,
                  tarball: `${registry}dependency-policy-fixture/-/fixture-${version}.tgz`
               }
            }
         ])
      )
      response.setHeader('content-type', 'application/json')
      response.end(
         JSON.stringify({
            name: 'dependency-policy-fixture',
            'dist-tags': {latest: '1.1.0'},
            time: {
               '1.0.0': new Date(Date.now() - 30 * 86400000).toISOString(),
               '1.1.0': new Date(Date.now() - 86400000).toISOString()
            },
            versions
         })
      )
   })
   await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
   t.after(() => new Promise((resolve) => server.close(resolve)))
   const registry = `http://127.0.0.1:${server.address().port}/`
   const manifest = {
      name: 'dependency-policy-test',
      version: '1.0.0',
      devEngines
   }
   await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
   await writeFile(join(directory, '.npmrc'), npmrc)
   await writeFile(join(directory, 'empty.npmrc'), '')
   await writeFile(join(directory, 'global.npmrc'), '')

   async function install(...args) {
      assert.ok(
         process.env.npm_execpath,
         'Run via npm run test-dependency-policy'
      )
      // Isolate npm configuration and cache without inheriting user credentials.
      const env = Object.fromEntries(
         Object.entries(process.env).filter(
            ([key]) => !/^npm_config_/i.test(key)
         )
      )
      return execFileAsync(
         process.execPath,
         [
            process.env.npm_execpath,
            'install',
            '--package-lock-only',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--fetch-retries=0',
            `--registry=${registry}`,
            ...args
         ],
         {
            cwd: directory,
            timeout: 30000,
            env: {
               ...env,
               NPM_CONFIG_USERCONFIG: join(directory, 'empty.npmrc'),
               NPM_CONFIG_GLOBALCONFIG: join(directory, 'global.npmrc'),
               NPM_CONFIG_CACHE: join(directory, 'cache'),
               NPM_CONFIG_UPDATE_NOTIFIER: 'false'
            }
         }
      )
   }
   const lockfile = async () =>
      JSON.parse(await readFile(join(directory, 'package-lock.json'), 'utf8'))
   return {directory, install, lockfile, manifest, registry}
}

test('npm selects an aged version and omits registry URLs, retaining SHA-512', async (t) => {
   const {install, lockfile} = await fixture(t)
   await install('dependency-policy-fixture@^1.0.0')
   const dependency = (await lockfile()).packages[
      'node_modules/dependency-policy-fixture'
   ]
   assert.equal(dependency.version, '1.0.0')
   assert.equal(dependency.integrity, integrity)
   assert.equal(Object.hasOwn(dependency, 'resolved'), false)
})

test('npm rejects an exact version inside the seven-day window', async (t) => {
   const {install} = await fixture(t)
   await assert.rejects(install('dependency-policy-fixture@1.1.0'), (error) => {
      assert.match(error.stderr, /ETARGET|ENOVERSIONS/)
      return true
   })
})

test('lockfile-only regeneration removes only the registry URL', async (t) => {
   const {directory, install, lockfile, registry} = await fixture(t)
   await install('dependency-policy-fixture@1.0.0')
   const before = await lockfile()
   const withURL = structuredClone(before)
   withURL.packages['node_modules/dependency-policy-fixture'].resolved =
      `${registry}dependency-policy-fixture/-/fixture-1.0.0.tgz`
   await writeFile(
      join(directory, 'package-lock.json'),
      JSON.stringify(withURL)
   )
   await install()
   assert.deepEqual(await lockfile(), before)
})

test('npm checks the developer package-manager requirement before installing', async (t) => {
   const {directory, install, manifest} = await fixture(t)
   assert.equal(devEngines.packageManager.name, 'npm')
   assert.equal(devEngines.packageManager.version, '>=11.10.0')
   assert.equal(devEngines.packageManager.onFail, 'error')
   const incompatible = structuredClone(manifest)
   incompatible.devEngines.packageManager.version = '>=999.0.0'
   await writeFile(
      join(directory, 'package.json'),
      JSON.stringify(incompatible)
   )
   await assert.rejects(install(), (error) => {
      assert.match(error.stderr, /EBADDEVENGINES/)
      return true
   })
})
