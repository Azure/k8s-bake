// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import * as core from '@actions/core'
import * as ioUtil from '@actions/io/lib/io-util'
import {ExecOptions} from '@actions/exec'
import * as utilities from './utilities.js'
import path from 'path'
import fs from 'fs'
import util from 'util'
import {getHelmPath, NameValuePair} from './helm-util.js'
import {findHelmArgumentSeparator} from './helm-arguments.js'
import {getKubectlPath} from './kubectl-util.js'
import {getKomposePath} from './kompose-util.js'

// Prefers $GITHUB_WORKSPACE/.k8s-bake/, falling back to $RUNNER_TEMP when there
// is no workspace. k8s-deploy v7 rejects manifests resolving outside the
// workspace, so RUNNER_TEMP output can no longer be deployed (#286).
export function getBakedManifestPath(): string {
   const fileName =
      utilities.BAKED_MANIFEST_PREFIX +
      utilities.getCurrentTime().toString() +
      '.yaml'

   const workspace = process.env['GITHUB_WORKSPACE']
   if (!!workspace) {
      const outputDirectory = path.join(
         workspace,
         utilities.BAKE_OUTPUT_DIRNAME
      )
      fs.mkdirSync(outputDirectory, {recursive: true})
      // Filename, not path: mkdirSync succeeds whether or not the directory
      // already existed, so bake owns only the file it writes.
      core.saveState(utilities.CLEANUP_STATE_KEY, fileName)
      return path.join(outputDirectory, fileName)
   }

   const tempDirectory = process.env['RUNNER_TEMP']
   if (!!tempDirectory) {
      core.warning(
         'GITHUB_WORKSPACE is not set; writing the baked manifest to RUNNER_TEMP. ' +
            'k8s-deploy v7 and newer reject manifests outside the workspace.'
      )
      return path.join(tempDirectory, fileName)
   }

   throw Error(
      'Unable to determine an output directory. Run in an environment where ' +
         'GITHUB_WORKSPACE or RUNNER_TEMP is set.'
   )
}

abstract class RenderEngine {
   public bake!: (isSilent: boolean) => Promise<any>
   protected getTemplatePath = () => getBakedManifestPath()
}

export class HelmRenderEngine extends RenderEngine {
   public bake = async (isSilent: boolean): Promise<any> => {
      const releaseName = core.getInput('releaseName', {required: false})
      if (releaseName?.startsWith('-')) {
         throw new Error('releaseName must not begin with "-"')
      }
      const helmPath = await getHelmPath()
      const chartInput = core.getInput('helmChart', {required: true})
      // A trailing option in arguments can consume the "--" boundary as its
      // value. Keep flag-shaped chart paths unambiguous in that case too.
      const chartPath = chartInput.startsWith('-')
         ? path.resolve(chartInput)
         : chartInput

      const options = {
         silent: isSilent
      } as ExecOptions

      const dependencyArgs = this.getDependencyArgs(chartPath)

      console.log('Running helm dependency update command..')
      await utilities.execCommand(helmPath, dependencyArgs, options)

      console.log('Getting helm version..')
      let isV3OrNewer = true
      await this.isHelmV3OrNewer(helmPath)
         .then((result) => {
            isV3OrNewer = result
         })
         .catch(() => {
            isV3OrNewer = false
         })

      try {
         if (!isV3OrNewer) {
            await utilities.execCommand(
               helmPath,
               [
                  'init',
                  '--client-only',
                  '--stable-repo-url',
                  'https://charts.helm.sh/stable'
               ],
               options
            )
         }
      } catch (ex) {
         core.warning(util.format('Could not run helm init command: ', ex))
      }

      console.log('Creating the template argument string..')
      const args = await this.getHelmTemplateArgs(
         helmPath,
         chartPath,
         isV3OrNewer,
         releaseName
      )

      console.log('Running helm template command..')
      const result = await utilities.execCommand(helmPath, args, options)

      const pathToBakedManifest = this.getTemplatePath()
      fs.writeFileSync(pathToBakedManifest, result.stdout)
      core.setOutput('manifestsBundle', pathToBakedManifest)
   }

   private getOverrideValues(overrides: string[]) {
      const overrideValues: NameValuePair[] = []
      overrides.forEach((arg) => {
         if (!arg.includes(':')) {
            core.warning(
               `Override "${arg}" is missing a ':' separator. Please use the format key:value.`
            )
            return
         }
         const overrideInput = arg.split(':')
         const overrideName = overrideInput[0]
         const overrideValue = overrideInput.slice(1).join(':').trim()
         overrideValues.push({
            name: overrideName,
            value: overrideValue
         } as NameValuePair)
      })

      return overrideValues
   }

   private getDependencyArgs(chartPath: string): string[] {
      let args: string[] = []
      args.push('dependency')
      args.push('update')
      args.push('--')
      args.push(chartPath)

      return args
   }

   private async getHelmTemplateArgs(
      helmPath: string,
      chartPath: string,
      isV3OrNewer: boolean,
      releaseName: string
   ): Promise<string[]> {
      let args: string[] = []
      args.push('template')
      const templateArgs = await getTemplateArguments()
      let separatorIndex = templateArgs.indexOf('--')
      if (separatorIndex > 0) {
         const help = await utilities.execCommand(
            helmPath,
            ['template', '--help'],
            {silent: true}
         )
         separatorIndex = findHelmArgumentSeparator(templateArgs, help.stdout)
      }
      const positionalArgs =
         separatorIndex < 0 ? [] : templateArgs.slice(separatorIndex + 1)
      args = args.concat(
         separatorIndex < 0
            ? templateArgs
            : templateArgs.slice(0, separatorIndex)
      )

      const namespace = core.getInput('namespace', {required: false})
      if (namespace) {
         args.push(`--namespace=${namespace}`)
      }

      if (!isV3OrNewer && releaseName) {
         args.push(`--name=${releaseName}`)
      }

      const overrideFilesInput = core.getInput('overrideFiles', {
         required: false
      })
      if (!!overrideFilesInput) {
         core.debug('Adding overrides file inputs')
         const overrideFiles = overrideFilesInput.split('\n')
         if (overrideFiles.length > 0) {
            overrideFiles.forEach((file) => {
               args.push('-f')
               args.push(file)
            })
         }
      }

      const overridesInput = core.getInput('overrides', {required: false})
      if (!!overridesInput) {
         core.debug('Adding overrides inputs')
         const overrides = overridesInput.split('\n')
         if (overrides.length > 0) {
            const overrideValues = this.getOverrideValues(overrides)
            overrideValues.forEach((overrideValue) => {
               args.push('--set')
               args.push(`${overrideValue.name}=${overrideValue.value}`)
            })
         }
      }

      // Coalesce a supplied separator with our boundary, placing generated
      // options before it and preserving user operands after it.
      args.push('--')
      args.push(...positionalArgs)
      if (isV3OrNewer && releaseName) args.push(releaseName)
      args.push(chartPath)
      return args
   }

   private async isHelmV3OrNewer(path: string) {
      let result = await utilities.execCommand(
         path,
         ['version', '--template', '{{.Version}}'],
         {silent: true}
      )
      const versionPart = result.stdout.split('.')[0].replace('v', '')
      const majorVersion = parseInt(versionPart, 10)
      if (isNaN(majorVersion)) {
         throw new Error(`Unable to parse Helm version from: ${result.stdout}`)
      }
      // Helm v3+ doesn't require init (Tiller was removed)
      return majorVersion >= 3
   }
}

export class KomposeRenderEngine extends RenderEngine {
   public bake = async (isSilent: boolean): Promise<any> => {
      const dockerComposeFilePath = core.getInput('dockerComposeFile', {
         required: true
      })
      if (!ioUtil.exists(dockerComposeFilePath)) {
         throw Error(
            util.format(
               'Docker compose file path %s does not exist. Please check the path specified',
               dockerComposeFilePath
            )
         )
      }

      const options = {
         silent: isSilent
      } as ExecOptions

      const komposePath = await getKomposePath()
      const pathToBakedManifest = this.getTemplatePath()
      core.debug('Running kompose command..')
      await utilities.execCommand(
         komposePath,
         ['convert', '-f', dockerComposeFilePath, '-o', pathToBakedManifest],
         options
      )
      core.setOutput('manifestsBundle', pathToBakedManifest)
   }
}

export class KustomizeRenderEngine extends RenderEngine {
   public bake = async (isSilent: boolean) => {
      const kubectlPath = await getKubectlPath()
      await this.validateKustomize(kubectlPath)
      const kustomizationPath = core.getInput('kustomizationPath', {
         required: true
      })
      if (!ioUtil.exists(kustomizationPath)) {
         throw Error(
            util.format(
               'kustomizationPath %s does not exist. Please check whether file exists or not.',
               kustomizationPath
            )
         )
      }

      const options = {
         silent: isSilent
      } as ExecOptions

      core.info('Creating the template argument string..')
      let tempArgs = ['kustomize', kustomizationPath]
      const userargs = await getTemplateArguments()
      tempArgs = tempArgs.concat(userargs)

      core.debug('Running kubectl kustomize command..')
      console.log(
         `[command] ${kubectlPath} kustomize ${core.getInput(
            'kustomizationPath'
         )}`
      )
      const result = await utilities.execCommand(kubectlPath, tempArgs, options)
      const pathToBakedManifest = this.getTemplatePath()
      fs.writeFileSync(pathToBakedManifest, result.stdout)
      core.setOutput('manifestsBundle', pathToBakedManifest)
   }

   private async validateKustomize(kubectlPath: string) {
      const result = await utilities.execCommand(kubectlPath, [
         'version',
         '--client=true',
         '-o',
         'json'
      ])
      if (!!result.stdout) {
         const clientVersion = JSON.parse(result.stdout).clientVersion
         const versionNumber = `${clientVersion.major}.${clientVersion.minor}`
         if (
            !clientVersion ||
            parseFloat(versionNumber) <
               parseFloat(utilities.MIN_KUBECTL_CLIENT_VERSION)
         ) {
            throw new Error(
               'kubectl client version equal to v1.14 or higher is required to use kustomize features'
            )
         }
      }
   }
}

async function getTemplateArguments() {
   const args: string[] = []
   const additionalArgs = core.getInput('arguments', {required: false})
   if (!!additionalArgs) {
      const argumentArray = additionalArgs
         .split(/[\n,;]+/) // split into each line
         .map((manifest) => manifest.trim()) // remove surrounding whitespace
         .filter((manifest) => manifest.length > 0) // remove any blanks
      if (argumentArray.length > 0) {
         argumentArray.forEach((arg) => {
            args.push(arg)
         })
      }
   }
   return args
}

export async function run() {
   try {
      const renderType = core.getInput('renderEngine', {required: true})
      let renderEngine: RenderEngine
      switch (renderType) {
         case 'helm':
         case 'helm2':
            renderEngine = new HelmRenderEngine()
            break
         case 'kompose':
            renderEngine = new KomposeRenderEngine()
            break
         case 'kustomize':
            renderEngine = new KustomizeRenderEngine()
            break
         default:
            throw Error('Unknown render engine')
      }

      let isSilent = core.getInput('silent', {required: false}) === 'true'

      try {
         await renderEngine.bake(isSilent)
      } catch (err) {
         throw Error(util.format('Failed to run bake action. Error: %s', err))
      }
   } catch (error) {
      core.setFailed((error as Error).message)
      throw error
   }
}
