import {vi} from 'vitest'
import * as core from '@actions/core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {HelmRenderEngine} from './bake.js'
import * as helmUtil from './helm-util.js'

// Opt in with HELM_TEST_BINARY=/absolute/path/to/helm (Helm 3). Everything
// runs against a dependency-free temporary chart with isolated Helm state.
const binary = process.env.HELM_TEST_BINARY

describe.skipIf(!binary)('Helm post-renderer option injection', () => {
   let directory: string
   let inputs: Record<string, string>
   let marker: string
   let renderer: string

   beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bake-helm-security-'))
      const chart = path.join(directory, 'chart')
      fs.mkdirSync(path.join(chart, 'templates'), {recursive: true})
      fs.writeFileSync(
         path.join(chart, 'Chart.yaml'),
         'apiVersion: v2\nname: test-chart\nversion: 0.1.0\n'
      )
      fs.writeFileSync(
         path.join(chart, 'templates', 'configmap.yaml'),
         `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
data:
  message: {{ .Values.message | quote }}
`
      )
      fs.writeFileSync(
         path.join(directory, 'values.yaml'),
         'message: from-file\n'
      )
      marker = path.join(directory, 'post-renderer-ran')
      renderer = path.join(directory, 'renderer.sh')
      fs.writeFileSync(
         renderer,
         '#!/bin/sh\nprintf executed > "$BAKE_TEST_MARKER"\ncat\n',
         {mode: 0o700}
      )
      inputs = {
         helmChart: chart,
         releaseName: 'safe-release',
         namespace: 'test-namespace',
         overrideFiles: path.join(directory, 'values.yaml'),
         overrides: 'message:from-override',
         arguments: '--debug'
      }
      vi.spyOn(core, 'getInput').mockImplementation(
         (name) => inputs[name] || ''
      )
      vi.spyOn(helmUtil, 'getHelmPath').mockResolvedValue(binary!)
      vi.stubEnv('BAKE_TEST_MARKER', marker)
      vi.stubEnv('GITHUB_WORKSPACE', directory)
      vi.stubEnv('HELM_CACHE_HOME', path.join(directory, 'cache'))
      vi.stubEnv('HELM_CONFIG_HOME', path.join(directory, 'config'))
      vi.stubEnv('HELM_DATA_HOME', path.join(directory, 'data'))
      vi.stubEnv('KUBECONFIG', path.join(directory, 'empty-kubeconfig'))
      fs.writeFileSync(path.join(directory, 'empty-kubeconfig'), '')
   })

   afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      fs.rmSync(directory, {recursive: true, force: true})
   })

   it.each(['safe-release', ''])(
      'renders release %s with namespace and overrides',
      async (releaseName) => {
         inputs.releaseName = releaseName
         await new HelmRenderEngine().bake(true)
         const output = vi
            .mocked(core.setOutput)
            .mock.calls.find(
               ([name]) => name === 'manifestsBundle'
            )![1] as string
         const manifest = fs.readFileSync(output, 'utf8')
         expect(manifest).toContain('namespace: test-namespace')
         expect(manifest).toContain('message: "from-override"')
         if (releaseName) expect(manifest).toContain(`name: ${releaseName}`)
         expect(fs.existsSync(marker)).toBe(false)
      }
   )

   it('rejects the reported releaseName payload without running its executable', async () => {
      inputs.releaseName = `--post-renderer=${renderer}`
      await expect(new HelmRenderEngine().bake(true)).rejects.toThrow(
         'releaseName must not begin with "-"'
      )
      expect(fs.existsSync(marker)).toBe(false)
      expect(core.setOutput).not.toHaveBeenCalled()
   })

   it('keeps a flag-shaped chart path from executing a post-renderer', async () => {
      inputs.helmChart = `--post-renderer=${renderer}`
      await expect(new HelmRenderEngine().bake(true)).rejects.toThrow()
      expect(fs.existsSync(marker)).toBe(false)
      expect(core.setOutput).not.toHaveBeenCalled()
   })

   it('allows an explicitly configured post-renderer through arguments', async () => {
      // Positive control: proves that the executable works and that the
      // dedicated options input retains its documented behavior.
      inputs.arguments = `--post-renderer=${renderer}`
      await new HelmRenderEngine().bake(true)
      expect(fs.readFileSync(marker, 'utf8')).toBe('executed')
      expect(core.setOutput).toHaveBeenCalledWith(
         'manifestsBundle',
         expect.any(String)
      )
   })
})
