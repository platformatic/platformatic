import { validationOptions } from '@platformatic/basic'
import { loadConfiguration } from '@platformatic/foundation'
import { transform } from '../config.js'
import { schema } from '../schema.js'
import { execute } from '../types.js'

export async function generateTypes (logger, configFile, _args) {
  const config = await loadConfiguration(configFile, schema, { transform, validationOptions })

  const count = await execute({ logger, config })

  if (count === 0) {
    logger.warn('No entities found in your schema. Types were NOT generated.')
    logger.warn('Make sure you have applied all the migrations and try again.')
  }
}

export const helpFooter = `
As a result of executing this command, the Platformatic DB will generate a \`types\` folder with a typescript file for each database entity. It will also generate a \`plt-env.d.ts\` file that injects the types into the Application instance.

You can find more details about the configuration format here:
* [Platformatic DB Configuration](https://docs.platformatic.dev/docs/reference/db/configuration)
`
