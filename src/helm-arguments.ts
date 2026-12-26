// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Helm's pflag help describes required values with a type, optional values
// with type[=default], and boolean switches without a type. Read the installed
// version's definitions rather than maintaining a version-specific flag list.
export function findHelmArgumentSeparator(
   args: string[],
   help: string
): number {
   const requiresValue = new Map<string, boolean>()
   for (const line of help.split('\n')) {
      const match = line.match(
         /^\s*(?:-([\w?]),\s+)?--([\w-]+)(?: ([^\s]+))? {2,}/
      )
      if (!match) continue
      const [, shorthand, name, type] = match
      const required = !!type && !type.includes('[=')
      requiresValue.set(`--${name}`, required)
      if (shorthand) requiresValue.set(`-${shorthand}`, required)
   }

   const consumesValue = (flag: string): boolean => {
      const required = requiresValue.get(flag)
      if (required === undefined) {
         throw new Error(
            `Unable to determine whether ${flag} takes a value from Helm template help`
         )
      }
      return required
   }

   for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === '--') return i
      if (arg.startsWith('--')) {
         if (!arg.includes('=') && consumesValue(arg)) i++
      } else if (arg.startsWith('-') && arg !== '-') {
         // pflag permits grouped switches and attached shorthand values.
         for (let j = 1; j < arg.length; j++) {
            const required = consumesValue(`-${arg[j]}`)
            if (arg[j + 1] === '=') break
            if (required) {
               if (j === arg.length - 1) i++
               break
            }
         }
      }
   }
   return -1
}
