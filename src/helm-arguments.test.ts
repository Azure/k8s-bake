import {vi} from 'vitest'
import * as core from '@actions/core'
import fs from 'fs'
import path from 'path'
import * as helmUtil from './helm-util.js'
import * as utilities from './utilities.js'
import {HelmRenderEngine} from './bake.js'
import {findHelmArgumentSeparator} from './helm-arguments.js'

const templateHelp = `Flags:
      --ca-file string                 CA bundle
      --dry-run string[="client"]      simulate an install
  -f, --values strings                 values files
  -g, --generate-name                  generate the name
Global Flags:
      --debug                          enable verbose output
  -n, --namespace string               namespace
`

describe('Helm separator parsing', () => {
   it.each([
      [['--ca-file', '--', '--debug'], -1],
      [['--ca-file', '--', '--debug', '--'], 3],
      [['--ca-file=--', '--'], 1],
      [['--debug', '--'], 1],
      [['--debug=false', '--'], 1],
      [['--dry-run', '--'], 1],
      [['--dry-run=client', '--'], 1],
      [['-n', '--', '--'], 2],
      [['-n--', '--'], 1],
      [['-n=--', '--'], 1],
      [['-gn', '--', '--'], 2],
      [['-gn--', '--'], 1],
      [['-g=false', '--'], 1],
      [['--', '--ca-file', '--'], 0],
      [['chart', '--debug', '--'], 2]
   ] as [string[], number][])(
      'locates the separator in %j',
      (args, expected) => {
         expect(findHelmArgumentSeparator(args, templateHelp)).toBe(expected)
      }
   )

   it('fails explicitly when flag arity cannot be determined', () => {
      expect(() =>
         findHelmArgumentSeparator(['--unknown', '--'], templateHelp)
      ).toThrow('Unable to determine whether --unknown takes a value')
   })

   it('uses the installed version definition for flags whose arity changed', () => {
      const legacyHelp = '      --dry-run   simulate an install\n'
      expect(findHelmArgumentSeparator(['--dry-run', '--'], legacyHelp)).toBe(1)
      const requiredHelp = '      --dry-run string   simulate an install\n'
      expect(findHelmArgumentSeparator(['--dry-run', '--'], requiredHelp)).toBe(
         -1
      )
   })
})

describe('Helm input option boundaries', () => {
   let inputs: Record<string, string>

   beforeEach(() => {
      inputs = {helmChart: 'chart', releaseName: 'my-release'}
      vi.spyOn(core, 'getInput').mockImplementation(
         (name) => inputs[name] || ''
      )
      vi.spyOn(helmUtil, 'getHelmPath').mockResolvedValue('helm')
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {})
      vi.stubEnv('GITHUB_WORKSPACE', '')
      vi.stubEnv('RUNNER_TEMP', '/tmp')
   })

   afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
   })

   it.each(['--post-renderer=/tmp/renderer', '-n', '--', '--debug'])(
      'rejects releaseName %s before resolving or invoking Helm',
      async (releaseName) => {
         inputs.releaseName = releaseName
         const exec = vi.spyOn(utilities, 'execCommand')
         await expect(new HelmRenderEngine().bake(true)).rejects.toThrow(
            'releaseName must not begin with "-"'
         )
         expect(helmUtil.getHelmPath).not.toHaveBeenCalled()
         expect(exec).not.toHaveBeenCalled()
         expect(fs.writeFileSync).not.toHaveBeenCalled()
      }
   )

   it.each(['v2.17.0', 'v3.16.2', 'v4.1.0'])(
      'keeps options before positional operands for Helm %s',
      async (version) => {
         inputs = {
            ...inputs,
            helmChart: '--post-renderer=/tmp/renderer',
            namespace: '--debug',
            arguments: '--debug',
            overrideFiles: 'values one.yaml\nvalues-two.yaml',
            overrides: 'image:example:tag\nreplicas:2'
         }
         const exec = vi
            .spyOn(utilities, 'execCommand')
            .mockImplementation(async (_tool, args) => ({
               code: 0,
               stdout: args[0] === 'version' ? version : 'manifest',
               stderr: ''
            }))
         await new HelmRenderEngine().bake(true)
         expect(exec).toHaveBeenCalledWith(
            'helm',
            ['dependency', 'update', '--', path.resolve(inputs.helmChart)],
            {silent: true}
         )
         expect(exec).toHaveBeenCalledWith(
            'helm',
            [
               'template',
               '--debug',
               '--namespace=--debug',
               ...(version.startsWith('v2') ? ['--name=my-release'] : []),
               '-f',
               'values one.yaml',
               '-f',
               'values-two.yaml',
               '--set',
               'image=example:tag',
               '--set',
               'replicas=2',
               '--',
               ...(version.startsWith('v2') ? [] : ['my-release']),
               path.resolve(inputs.helmChart)
            ],
            {silent: true}
         )
      }
   )

   it.each(['v2.17.0', 'v3.16.2', 'v4.1.0'])(
      'coalesces a supplied separator without promoting operands to options for Helm %s',
      async (version) => {
         inputs.arguments = '--debug\n--\n--post-renderer=/tmp/renderer'
         inputs.namespace = 'test-namespace'
         inputs.overrideFiles = 'values.yaml'
         inputs.overrides = 'replicas:2'
         const exec = vi
            .spyOn(utilities, 'execCommand')
            .mockImplementation(async (_tool, args) => ({
               code: 0,
               stdout:
                  args[0] === 'version'
                     ? version
                     : args.includes('--help')
                       ? templateHelp
                       : 'manifest',
               stderr: ''
            }))

         await new HelmRenderEngine().bake(true)

         expect(exec).toHaveBeenCalledWith(
            'helm',
            [
               'template',
               '--debug',
               '--namespace=test-namespace',
               ...(version.startsWith('v2') ? ['--name=my-release'] : []),
               '-f',
               'values.yaml',
               '--set',
               'replicas=2',
               '--',
               '--post-renderer=/tmp/renderer',
               ...(version.startsWith('v2') ? [] : ['my-release']),
               'chart'
            ],
            {silent: true}
         )
      }
   )

   it.each(['v2.17.0', 'v3.16.2', 'v4.1.0'])(
      'preserves literal separator values before generated options for Helm %s',
      async (version) => {
         inputs.arguments = '--ca-file\n--\n--debug\n--'
         inputs.namespace = 'test-namespace'
         const exec = vi
            .spyOn(utilities, 'execCommand')
            .mockImplementation(async (_tool, args) => ({
               code: 0,
               stdout:
                  args[0] === 'version'
                     ? version
                     : args.includes('--help')
                       ? templateHelp
                       : 'manifest',
               stderr: ''
            }))

         await new HelmRenderEngine().bake(true)

         expect(exec).toHaveBeenCalledWith(
            'helm',
            [
               'template',
               '--ca-file',
               '--',
               '--debug',
               '--namespace=test-namespace',
               ...(version.startsWith('v2') ? ['--name=my-release'] : []),
               '--',
               ...(version.startsWith('v2') ? [] : ['my-release']),
               'chart'
            ],
            {silent: true}
         )
      }
   )

   it.each(['v2.17.0', 'v3.16.2', 'v4.1.0'])(
      'supports an omitted release name for Helm %s',
      async (version) => {
         inputs.releaseName = ''
         const exec = vi
            .spyOn(utilities, 'execCommand')
            .mockImplementation(async (_tool, args) => ({
               code: 0,
               stdout: args[0] === 'version' ? version : 'manifest',
               stderr: ''
            }))
         await new HelmRenderEngine().bake(true)
         expect(exec).toHaveBeenCalledWith(
            'helm',
            ['template', '--', 'chart'],
            {silent: true}
         )
      }
   )
})
